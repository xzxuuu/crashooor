/**
 * Drives one full round against a real cluster.
 *
 * Proven on devnet against 9yRyfQnLjSZMj8P2bDtLRVZHkv9ccnenYkg9okie9x6f:
 * initialize_house, initialize_seed_batch, deposit, place_bet, close_betting,
 * finalize_round and settle_cashout, with both settle outcomes observed (round 2
 * lost, rounds 3 and 4 paid out with the winner balance asserted to increase).
 *
 * It costs real SOL: every round deposits DEPOSIT_LAMPORTS into the vault as
 * hSOL collateral that only returns through the 24 hour withdrawal cooldown, so
 * it is run by hand rather than wired into a gate.
 */
import { readFileSync } from "node:fs";
import {
  buildCloseBetting,
  buildCommitGameRound,
  buildDeposit,
  buildFinalizeRound,
  buildInitializeHouse,
  buildInitializeSeedBatch,
  buildPlaceBet,
  buildSettleCashout,
  type DecodedGameRound,
  type DecodedHouseBankroll,
  type DecodedUserBet,
  decodeKnownAccount,
  deriveAssociatedTokenAddress,
  deriveGameRound,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
  deriveUserBet,
  PROGRAM_ADDRESS,
} from "@crashooor/chain";
import { chainLeafHash, merkleNode, seedCommitment } from "@crashooor/protocol";
import {
  address,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  fetchEncodedAccount,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { createKitRpcAdapter } from "../services/relayer/src/rpc";
import { KitTransactionExecutor } from "../services/relayer/src/submitter";

/**
 * Mirrors the program's derive_outcome so the rehearsal can choose a seed that
 * settles as a win. crash_point_bps is:
 *   None (instant crash) when outcome_u < Q * 150 / 10000
 *   else min(1_000_000, 10_000 * (Q - threshold) / (outcome_u - threshold + 1))
 * with Q = 1 << 53 and outcome_u = hmac_sha256(seed, domain || round_le)[..8]
 * interpreted big endian then shifted right 11.
 */
function crashPointBps(outcomeU: bigint): number | null {
  const Q = 1n << 53n;
  const threshold = (Q * 150n) / 10_000n;
  if (outcomeU < threshold) return null;
  const bps = (10_000n * (Q - threshold)) / (outcomeU - threshold + 1n);
  return bps > 1_000_000n ? 1_000_000 : Number(bps);
}

function outcomeForSeed(seed: Uint8Array, roundId: bigint): number | null {
  const mac = new Bun.CryptoHasher("sha256", seed);
  mac.update(OUTCOME_DOMAIN);
  const le = new Uint8Array(8);
  new DataView(le.buffer).setBigUint64(0, roundId, true);
  mac.update(le);
  // One digest call only: a second call returns a fresh hasher state, so reading
  // the digest twice silently yields different bytes and the seed search would
  // never agree with the program.
  const digest = new Uint8Array(mac.digest());
  let value = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    value = (value << 8n) | BigInt(digest[i]);
  }
  return crashPointBps(value >> 11n);
}

function findWinningSeed(roundId: bigint, minBps: number): { seed: Uint8Array; crashBps: number } {
  for (let attempt = 0; attempt < 200_000; attempt += 1) {
    const seed = new Uint8Array(32);
    new DataView(seed.buffer).setUint32(0, attempt, true);
    seed[4] = 0x11;
    const crashBps = outcomeForSeed(seed, roundId);
    if (crashBps !== null && crashBps >= minBps) {
      return { seed, crashBps };
    }
  }
  throw new Error(`no winning seed found for round ${roundId} within 200000 attempts`);
}

const OUTCOME_DOMAIN = new TextEncoder().encode("crash_bankroll/outcome/v1");

const DEFAULT_RPC = "https://api.devnet.solana.com";

const BETTING_SECONDS = 90n;
const MIN_ROUND_SECONDS = 3n;
const FINALIZATION_TIMEOUT_SECONDS = 120n;
// Enough to cover DEPOSIT_LAMPORTS plus fees and the ATA rent the deposit path
// touches. A large fixed floor only stops the rehearsal early: each round locks
// its deposit into the vault as hSOL collateral, so a floor set well above the
// deposit exhausts the wallet and prevents the remaining rounds from running.
// Sized to what the rehearsal wallet can actually cover: a deposit transfers
// the full amount into the vault, so it must fit in the authority balance or
// preflight rejects it for insufficient funds. 0.2 SOL exercises the identical
// deposit, bet, close, finalize and settle path as a 5 SOL deposit would.
const DEPOSIT_LAMPORTS = 200_000_000n;

const MIN_AUTHORITY_LAMPORTS = DEPOSIT_LAMPORTS + 20_000_000n;
const PLAYER_FLOOR_LAMPORTS = 20_000_000n;
// The house can only take a bet it can cover. bankroll_is_consistent requires
// vault >= hsol_supply + reserved, and a deposit mints hSOL 1:1 against the SOL
// it adds, so the only slack is the vault's rent buffer (650,240 lamports
// observed on devnet). At 2x auto cashout that 0.0003 SOL stake reserves
// 0.0006 SOL, which fits. A 0.001 SOL stake reserves 0.002 SOL and the program
// correctly rejects it with BankrollInsolvent.
const STAKE_LAMPORTS = 300_000n;
const AUTO_CASHOUT_BPS = 20_000;

export type RehearsalResult = {
  ok: boolean;
  steps: { label: string; detail: string }[];
  programId: string;
  roundId: string;
};

type Options = {
  rpcUrl: string;
  authorityPath: string;
  playerPath?: string;
  label: string;
};

function report(steps: { label: string; detail: string }[], label: string, detail: unknown): void {
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  steps.push({ label, detail: text });
  console.log(`rehearsal:${label} ${text}`);
}

function sol(lamports: bigint): string {
  return (Number(lamports) / 1e9).toFixed(4);
}

export async function rehearse(options: Options): Promise<RehearsalResult> {
  const steps: { label: string; detail: string }[] = [];
  const rpc = createSolanaRpc(options.rpcUrl as `http://${string}`);
  const authority = await createKeyPairSignerFromBytes(
    new Uint8Array(JSON.parse(readFileSync(options.authorityPath, "utf8")) as number[]),
  );
  const player =
    options.playerPath === undefined
      ? authority
      : await createKeyPairSignerFromBytes(
          new Uint8Array(JSON.parse(readFileSync(options.playerPath, "utf8")) as number[]),
        );
  if (options.playerPath === undefined) {
    report(steps, "player", "no player keypair supplied, the authority places the bet");
  }
  const payer = { address: authority.address, signer: authority };
  const playerPayer = { address: player.address, signer: player };

  const port = createKitRpcAdapter(options.rpcUrl);
  const executor = new KitTransactionExecutor(port);

  const send = async (
    instructions: Instruction[],
    signers: KeyPairSigner[] = [authority],
    label = "instruction",
  ): Promise<string> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const built = await executor.buildAndSign({
        instructions,
        feePayer: signers[0],
        signers,
      });
      try {
        await port.sendTransaction(built.transaction, {
          encoding: "base64",
          skipPreflight: false,
          preflightCommitment: "confirmed",
          maxRetries: 0,
        });
      } catch (error) {
        const logs = (error as { cause?: { logs?: string[] } })?.cause?.logs;
        throw new Error(
          `${label} was rejected: ${error instanceof Error ? error.message : "unknown"}${
            Array.isArray(logs) && logs.length > 0 ? ` | logs: ${logs.join(" ; ")}` : ""
          }`,
        );
      }
      for (let probe = 0; probe < 12; probe += 1) {
        await Bun.sleep(500);
        const [status] = await port.getSignatureStatuses([built.signature], true);
        if (status === null) continue;
        if (status.err) {
          throw new Error(`${label} failed on chain: ${Bun.inspect(status.err)}`);
        }
        return built.signature;
      }
      report(steps, "retry", `${label} was not seen after 6s, resubmitting`);
    }
    throw new Error(`${label} was never included after three attempts`);
  };

  const settle = async (
    label: string,
    check: () => Promise<boolean | undefined>,
  ): Promise<void> => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (await check()) return;
      await Bun.sleep(500);
    }
    throw new Error(`${label} was not observed on chain`);
  };

  const balanceOf = async (target: string): Promise<bigint> => {
    const account = await fetchEncodedAccount(rpc, address(target), { commitment: "confirmed" });
    return account.exists ? account.lamports : 0n;
  };
  const exists = async (target: string): Promise<boolean> =>
    (await fetchEncodedAccount(rpc, address(target), { commitment: "confirmed" })).exists;
  const readAccount = async (
    target: string,
  ): Promise<DecodedHouseBankroll | DecodedGameRound | DecodedUserBet | null> => {
    const account = await fetchEncodedAccount(rpc, address(target), { commitment: "confirmed" });
    if (!account.exists) return null;
    return decodeKnownAccount(account.data) as never;
  };

  if (!(await exists(PROGRAM_ADDRESS))) {
    throw new Error(
      `the program is not deployed at ${PROGRAM_ADDRESS} on ${options.rpcUrl}; run deploy:program first`,
    );
  }
  report(steps, "program", { id: PROGRAM_ADDRESS, cluster: options.label });

  const balance = BigInt(
    Math.floor(Number((await rpc.getBalance(authority.address).send()).value)),
  );
  if (balance < MIN_AUTHORITY_LAMPORTS) {
    throw new Error(
      `the authority holds ${sol(balance)} SOL, below the ${sol(MIN_AUTHORITY_LAMPORTS)} SOL floor`,
    );
  }
  const playerBalance = await balanceOf(player.address);
  if (playerBalance < PLAYER_FLOOR_LAMPORTS) {
    throw new Error(
      `the player holds ${sol(playerBalance)} SOL, below the ${sol(PLAYER_FLOOR_LAMPORTS)} SOL floor`,
    );
  }
  report(steps, "funding", {
    authority: `${sol(balance)} SOL`,
    player: `${sol(playerBalance)} SOL`,
  });

  const [housePda] = await deriveHouseBankroll();
  const [vaultPda] = await deriveHouseBankrollVault();
  const [mintPda] = await deriveHsolMint();

  let house = (await readAccount(housePda)) as DecodedHouseBankroll | null;
  if (!house) {
    const signature = await send(
      [
        buildInitializeHouse({
          payer,
          authority: payer,
          house: housePda,
          vault: vaultPda,
          hsol_mint: mintPda,
          minRoundDurationSeconds: MIN_ROUND_SECONDS,
          finalizationTimeoutSeconds: FINALIZATION_TIMEOUT_SECONDS,
        }),
      ],
      [authority],
      "initialize_house",
    );
    report(steps, "initialize_house", signature);
    await settle("initialize_house", async () => {
      return (await readAccount(housePda)) !== null;
    });
    house = (await readAccount(housePda)) as DecodedHouseBankroll;
  }
  if (String(house.authority) !== String(authority.address)) {
    throw new Error(
      `the house on ${options.label} is controlled by ${String(house.authority)}, not the configured authority`,
    );
  }
  report(steps, "house", {
    authority: String(house.authority),
    activeRound: house.hasActiveRound,
    batchInitialized: house.batchInitialized,
  });
  if (house.hasActiveRound) {
    throw new Error(
      `round ${house.activeRoundId} is still active; let it resolve before rehearsing`,
    );
  }

  // The batch root is committed on chain and commit_game_round verifies the
  // merkle chain against it, so a seed cannot be swapped in later: it must be a
  // leaf of whatever root is already committed. When the live batch still has a
  // leaf available we therefore have to use one of its own leaves, and can only
  // exercise the payout branch if that leaf happens to settle as a win for this
  // round. Otherwise report it and rehearse the loss branch, which is still a
  // full round. Once the batch is exhausted commit_game_round clears
  // batch_initialized and a fresh root, built around a chosen winning seed, is
  // committed here.
  const roundId = house.nextRoundId;
  const live = house.batchInitialized;
  const batchLeaves = [new Uint8Array(32).fill(0x5a), new Uint8Array(32).fill(0xa5)];
  // Which leaf a round must use is decided by the cursor, not by the outcome.
  //
  // The batch root is committed on chain and the program rebuilds it from the seed
  // and its siblings, so a round can only consume the leaf at its own index. Picking
  // whichever leaf happens to win made this script try to commit leaf 12's value at
  // index 13, which the program rejects with an invalid merkle proof, so the round
  // could never be committed at all. The seed is only a choice when a fresh batch is
  // about to be built around it.
  let candidate: { seed: Uint8Array; crashBps: number | null };
  if (live) {
    const position = house.batchNextIndex - house.batchStartIndex;
    const seed = batchLeaves[Number(position)];
    if (seed === undefined) {
      throw new Error(
        `the committed batch has no leaf at index ${String(house.batchNextIndex)}; it covers ${String(
          house.batchStartIndex,
        )} to ${String(house.batchEndIndex)}`,
      );
    }
    candidate = { seed, crashBps: outcomeForSeed(seed, roundId) };
  } else {
    candidate = findWinningSeed(roundId, AUTO_CASHOUT_BPS);
  }
  const commitment = candidate.seed;
  const siblingSeed =
    commitment[0] === 0x5a ? new Uint8Array(32).fill(0xa5) : new Uint8Array(32).fill(0x5a);
  const root = merkleNode(
    chainLeafHash(seedCommitment(commitment)),
    chainLeafHash(seedCommitment(siblingSeed)),
  );
  if (!house.batchInitialized) {
    const signature = await send(
      [
        buildInitializeSeedBatch({
          house: housePda,
          authority: payer,
          root,
          startIndex: house.nextRoundId,
          leafCount: 2n,
          depth: 1,
        }),
      ],
      [authority],
      "initialize_seed_batch",
    );
    report(steps, "initialize_seed_batch", signature);
    await settle("initialize_seed_batch", async () => {
      const value = (await readAccount(housePda)) as DecodedHouseBankroll | null;
      return value?.batchInitialized;
    });
    house = (await readAccount(housePda)) as DecodedHouseBankroll;
  }
  // Continue the batch where the previous rehearsal left off. The root is
  // merkleNode(leafA, leafB) at depth 1, so index 0 is proved against leafB and
  // index 1 against leafA, with the same proof shape.
  const leafIndex = house.batchNextIndex;
  if (leafIndex >= house.batchEndIndex) {
    throw new Error(
      `the seed batch is exhausted (cursor ${leafIndex}, end ${house.batchEndIndex}); a new batch must be committed before rehearsing again`,
    );
  }
  // Rehearse the payout branch, not just the loss branch: pick a seed whose
  // derived crash point clears AUTO_CASHOUT_BPS for this round id. The seed is
  // chosen after the round id is known because derive_outcome mixes round_id in.
  const leafSibling = chainLeafHash(seedCommitment(siblingSeed));
  const willWin = candidate.crashBps !== null && candidate.crashBps >= AUTO_CASHOUT_BPS;
  report(steps, willWin ? "winning_seed" : "losing_seed", {
    roundId: String(roundId),
    crashBps: String(candidate.crashBps),
    note: live
      ? "the live seed batch pins the seed; the payout branch needs an exhausted batch or a dedicated seed"
      : "chosen to clear the auto cashout threshold",
  });
  const playerHsol = (await deriveAssociatedTokenAddress(player.address, mintPda))[0];
  const deposit = await send(
    [
      buildDeposit({
        depositor: player,
        recipient: playerHsol,
        house: housePda,
        vault: vaultPda,
        hsol_mint: mintPda,
        amount: DEPOSIT_LAMPORTS,
      }),
    ],
    [player],
    "deposit",
  );
  await settle("deposit", async () => {
    return exists(playerHsol);
  });
  report(steps, "deposit", { lamports: String(DEPOSIT_LAMPORTS), signature: deposit });

  const [roundPda] = await deriveGameRound(roundId);
  const proof = [leafSibling, ...Array.from({ length: 23 }, () => new Uint8Array(32))];
  const commit = await send(
    [
      buildCommitGameRound({
        payer,
        house: housePda,
        authority: payer,
        vault: vaultPda,
        round: roundPda,
        roundId,
        seedCommitment: seedCommitment(commitment),
        merkleSiblings: proof,
        bettingDurationSeconds: BETTING_SECONDS,
      }),
    ],
    [authority],
    "commit_game_round",
  );
  report(steps, "commit_game_round", { roundId: String(roundId), signature: commit });
  await settle("commit_game_round", async () => {
    const value = (await readAccount(roundPda)) as DecodedGameRound | null;
    return value !== null && value.state === "Betting";
  });
  const opened = (await readAccount(roundPda)) as DecodedGameRound | null;
  if (opened?.state !== "Betting") {
    throw new Error(`round ${roundId} did not open for betting`);
  }

  const [betPda] = await deriveUserBet(roundId, player.address);
  const bet = await send(
    [
      buildPlaceBet({
        player: playerPayer,
        house: housePda,
        round: roundPda,
        vault: vaultPda,
        hsol_mint: mintPda,
        bet: betPda,
        roundId,
        stakeLamports: STAKE_LAMPORTS,
        autoCashoutBps: AUTO_CASHOUT_BPS,
      }),
    ],
    [player],
    "place_bet",
  );
  await settle("place_bet", async () => {
    return (await readAccount(betPda)) !== null;
  });
  const placed = (await readAccount(betPda)) as DecodedUserBet | null;
  if (placed?.status !== "Pending") {
    throw new Error("the bet was not recorded as pending");
  }
  report(steps, "place_bet", {
    stake: STAKE_LAMPORTS.toString(),
    maxPayout: String(placed.maxPayoutLamports),
    signature: bet,
  });

  const bettingEndsAt = Number(opened.bettingEndsAt);
  const waitUntil = async (label: string, target: number): Promise<void> => {
    const delay = target - (await chainUnixSeconds(rpc));
    report(steps, `wait:${label}`, `${Math.max(0, delay)}s`);
    if (delay > 0) await Bun.sleep(delay * 1_000 + 1_200);
  };

  await waitUntil("betting_closes", bettingEndsAt);
  const close = await send(
    [buildCloseBetting({ round: roundPda, roundId })],
    [authority],
    "close_betting",
  );
  await settle("close_betting", async () => {
    const value = (await readAccount(roundPda)) as DecodedGameRound | null;
    return value !== null && value.state === "AwaitingFinalization";
  });
  const awaiting = (await readAccount(roundPda)) as DecodedGameRound | null;
  if (awaiting?.state !== "AwaitingFinalization") {
    throw new Error(`close_betting left the round in ${String(awaiting?.state)}`);
  }
  report(steps, "close_betting", close);

  await waitUntil("min_finalize_at", Number(awaiting.minFinalizeAt));
  const revealSeed = commitment;
  const finalize = await send(
    [
      buildFinalizeRound({
        house: housePda,
        authority: payer,
        round: roundPda,
        roundId,
        seed: revealSeed,
      }),
    ],
    [authority],
    "finalize_round",
  );
  await settle("finalize_round", async () => {
    const value = (await readAccount(roundPda)) as DecodedGameRound | null;
    return value !== null && (value.state === "Finalized" || value.state === "Completed");
  });
  const finalized = (await readAccount(roundPda)) as DecodedGameRound | null;
  if (!finalized || (finalized.state !== "Finalized" && finalized.state !== "Completed")) {
    throw new Error(`finalize_round left the round in ${String(finalized?.state)}`);
  }
  report(steps, "finalize_round", {
    state: finalized.state,
    crashBps: Number(finalized.crashBps),
    crashTimeMillis: String(finalized.crashTimeMillis),
    signature: finalize,
  });

  const playerBefore = await balanceOf(player.address);
  const settleSignature = await send(
    [
      buildSettleCashout({
        house: housePda,
        round: roundPda,
        bet: betPda,
        vault: vaultPda,
        hsol_mint: mintPda,
        player: player.address,
        roundId,
      }),
    ],
    [authority],
    "settle_cashout",
  );
  await settle("settle_cashout", async () => {
    const value = (await readAccount(betPda)) as DecodedUserBet | null;
    return value !== null && (value.status === "Paid" || value.status === "Lost");
  });
  const settled = (await readAccount(betPda)) as DecodedUserBet;
  const playerAfter = await balanceOf(player.address);
  const won = settled.status === "Paid";
  const payout = won ? placed.maxPayoutLamports : 0n;
  if (!won && settled.status !== "Lost") {
    throw new Error(`the bet settled into an unexpected status: ${settled.status}`);
  }
  if (won && playerAfter < playerBefore + payout - 10_000n) {
    throw new Error("the winner was not paid");
  }
  report(steps, "settle_cashout", {
    status: settled.status,
    payout: payout.toString(),
    signature: settleSignature,
  });

  return { ok: true, steps, programId: PROGRAM_ADDRESS, roundId: String(roundId) };
}

async function chainUnixSeconds(rpc: ReturnType<typeof createSolanaRpc>): Promise<number> {
  const slot = (await rpc.getSlot().send()) as bigint;
  const time = (await rpc.getBlockTime(slot).send()) as unknown as number | null;
  return Number(time ?? 0);
}

if (import.meta.main) {
  const rpcUrl = process.env.REHEARSAL_RPC_URL ?? DEFAULT_RPC;
  const authorityPath = process.env.REHEARSAL_AUTHORITY_KEYPAIR ?? process.env.LOCAL_KEYPAIR ?? "";
  if (!authorityPath) {
    console.error("REHEARSAL_AUTHORITY_KEYPAIR is required");
    process.exit(2);
  }
  const playerPath = process.env.REHEARSAL_PLAYER_KEYPAIR ?? process.env.LOCAL_PLAYER_KEYPAIR;
  try {
    const result = await rehearse({
      rpcUrl,
      authorityPath,
      playerPath,
      label: process.env.REHEARSAL_LABEL ?? "devnet",
    });
    console.log(
      `rehearsal:passed ${result.programId} round ${result.roundId} in ${result.steps.length} steps`,
    );
  } catch (error) {
    console.error(`rehearsal:failed ${error instanceof Error ? error.message : "unknown"}`);
    process.exit(1);
  }
}
