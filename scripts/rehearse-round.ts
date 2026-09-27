/**
 * IN PROGRESS: drives one full round on a real cluster and is the planned devnet
 * rehearsal. It lands initialize_house, initialize_seed_batch,
 * commit_game_round and deposit on a local validator; place_bet still fails
 * simulation there, so this is deliberately not wired into any gate. Run it by
 * hand against a validator you started yourself before trusting it on devnet.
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
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  fetchEncodedAccount,
  getSignatureFromTransaction,
  type Instruction,
  type KeyPairSigner,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionWithSigners,
} from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import { createKitRpcAdapter } from "../services/relayer/src/rpc";
import { KitTransactionExecutor } from "../services/relayer/src/submitter";

const DEFAULT_RPC = "https://api.devnet.solana.com";

const BETTING_SECONDS = 3n;
const MIN_ROUND_SECONDS = 3n;
const FINALIZATION_TIMEOUT_SECONDS = 120n;
const MIN_AUTHORITY_LAMPORTS = 500_000_000n;
const PLAYER_FLOOR_LAMPORTS = 50_000_000n;
const DEPOSIT_LAMPORTS = 5_000_000_000n;
const STAKE_LAMPORTS = 1_000_000n;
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
  playerPath: string;
  label: string;
  fundPlayerLamports?: bigint;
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
  const player = await createKeyPairSignerFromBytes(
    new Uint8Array(JSON.parse(readFileSync(options.playerPath, "utf8")) as number[]),
  );
  const payer = { address: authority.address, signer: authority };
  const playerPayer = { address: player.address, signer: player };

  const port = createKitRpcAdapter(options.rpcUrl);
  const executor = new KitTransactionExecutor(port);

  const send = async (
    instructions: Instruction[],
    signers: KeyPairSigner[] = [authority],
    label = "instruction",
  ): Promise<string> => {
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
        maxRetries: 2,
      });
    } catch (error) {
      throw new Error(
        `${label} was rejected: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
    return built.signature;
  };

  const settle = async (
    label: string,
    check: () => Promise<boolean | undefined>,
  ): Promise<void> => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (await check()) return;
      await Bun.sleep(400);
    }
    throw new Error(`${label} was not observed on chain`);
  };

  const _accountAt = async (target: string) =>
    (await rpc.getAccountInfo(address(target)).send()).value;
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
  const playerFunded = await balanceOf(player.address);
  if (options.fundPlayerLamports !== undefined && playerFunded < PLAYER_FLOOR_LAMPORTS) {
    const signature = await send(
      [
        getTransferSolInstruction({
          source: authority,
          destination: address(player.address),
          amount: options.fundPlayerLamports,
        }),
      ],
      [authority],
      "fund_player",
    );
    report(steps, "fund_player", { lamports: String(options.fundPlayerLamports), signature });
    await settle("fund_player", async () => {
      return (await balanceOf(player.address)) >= PLAYER_FLOOR_LAMPORTS;
    });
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

  const seed = new Uint8Array(32).fill(0x5a);
  const leaf = chainLeafHash(seedCommitment(seed));
  const sibling = chainLeafHash(seedCommitment(new Uint8Array(32).fill(0xa5)));
  const root = merkleNode(leaf, sibling);
  if (!house.batchInitialized) {
    const signature = await send(
      [
        buildInitializeSeedBatch({
          house: housePda,
          authority: payer,
          root,
          startIndex: 0n,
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
  const leafIndex = house.batchNextIndex;
  if (leafIndex !== 0n) {
    throw new Error(
      `the seed batch cursor is at ${leafIndex}; the rehearsal only proves the first leaf of a fresh batch`,
    );
  }

  const roundId = house.nextRoundId;
  const [roundPda] = await deriveGameRound(roundId);
  const proof = [sibling, ...Array.from({ length: 23 }, () => new Uint8Array(32))];
  const commitment = seed;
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
  const revealSeed = seed;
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

export async function fundPlayer(options: {
  rpcUrl: string;
  authorityPath: string;
  playerPath: string;
  amount: bigint;
}): Promise<string> {
  const authority = await createKeyPairSignerFromBytes(
    new Uint8Array(JSON.parse(readFileSync(options.authorityPath, "utf8")) as number[]),
  );
  const player = await createKeyPairSignerFromBytes(
    new Uint8Array(JSON.parse(readFileSync(options.playerPath, "utf8")) as number[]),
  );
  const signature = await signAndSend(
    options.rpcUrl,
    [getTransferSolInstruction({ source: authority, destination: player, amount: options.amount })],
    [authority],
  );
  return signature;
}

async function signAndSend(
  rpcUrl: string,
  instructions: Instruction[],
  signers: KeyPairSigner[],
): Promise<string> {
  const rpc = createSolanaRpc(rpcUrl as `http://${string}`);
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (value) => setTransactionMessageFeePayerSigner(signers[0], value),
    (value) => setTransactionMessageLifetimeUsingBlockhash(blockhash, value),
    (value) => appendTransactionMessageInstructions(instructions, value),
  );
  const signed = await signTransactionWithSigners(signers, compileTransaction(message));
  return getSignatureFromTransaction(signed);
}

if (import.meta.main) {
  const rpcUrl = process.env.REHEARSAL_RPC_URL ?? DEFAULT_RPC;
  const authorityPath = process.env.REHEARSAL_AUTHORITY_KEYPAIR ?? process.env.LOCAL_KEYPAIR ?? "";
  const playerPath = process.env.REHEARSAL_PLAYER_KEYPAIR ?? process.env.LOCAL_PLAYER_KEYPAIR ?? "";
  if (!authorityPath || !playerPath) {
    console.error("REHEARSAL_AUTHORITY_KEYPAIR and REHEARSAL_PLAYER_KEYPAIR are required");
    process.exit(2);
  }
  try {
    const result = await rehearse({
      rpcUrl,
      authorityPath,
      playerPath,
      label: process.env.REHEARSAL_LABEL ?? "devnet",
      fundPlayerLamports:
        process.env.REHEARSAL_FUND_PLAYER_LAMPORTS === undefined
          ? undefined
          : BigInt(process.env.REHEARSAL_FUND_PLAYER_LAMPORTS),
    });
    console.log(
      `rehearsal:passed ${result.programId} round ${result.roundId} in ${result.steps.length} steps`,
    );
  } catch (error) {
    console.error(`rehearsal:failed ${error instanceof Error ? error.message : "unknown"}`);
    process.exit(1);
  }
}
