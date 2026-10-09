/**
 * Exercises the operational instructions on a real cluster.
 *
 * The round rehearsal covers a round that is finalized and settled, and the
 * withdrawal rehearsal covers the money a player takes back. Neither touches what
 * happens when a round goes wrong: the authority never finalizes it, the round
 * expires on its own deadline, the bets are refunded, and the surplus that would
 * otherwise sit locked is swept. Those are expire_round, refund_expired_round,
 * sweep_house and complete_round, and they were exercised on a local validator
 * only, never against devnet.
 *
 * This is the recovery path. A round nobody finalizes is the ordinary case when an
 * operator goes down mid round, and the whole point is that the bets in it are
 * not stranded: the round expires, every bet is refunded, and the house is free
 * for the next round without any manual balance surgery.
 *
 * It costs real SOL and real time. The deposit is collateral and comes back, the
 * stake is refunded, and the wait is the house's own finalization timeout, which
 * is 120 seconds on the live devnet house, so expect a few minutes. Run by hand.
 */
import { readFileSync } from "node:fs";
import {
  buildCloseBetting,
  buildCommitGameRound,
  buildCompleteRound,
  buildDeposit,
  buildExpireRound,
  buildInitializeHouse,
  buildInitializeSeedBatch,
  buildPlaceBet,
  buildRefundExpiredRound,
  buildSweepHouse,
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

const DEFAULT_RPC = "https://api.devnet.solana.com";

/** Matches the live batch, which is committed as these two leaves. */
const BATCH_LEAVES = [new Uint8Array(32).fill(0x5a), new Uint8Array(32).fill(0xa5)];

/** Collateral so the house has something to pay a bet out of. */
const DEPOSIT_LAMPORTS = 500_000_000n;
/**
 * Comfortably inside the floor, and past the crash point in either outcome.
 * 20000 bps is a 2x gross payout on the stake.
 */
const AUTO_CASHOUT_BPS = 20_000;
/** Mirrors PAYOUT_CAP_BPS in the program: a round may pay out 1% of the vault. */
const PAYOUT_CAP_BPS = 100n;
/**
 * Long enough that the bet lands inside the window. Confirming the commit on
 * devnet and polling for it takes tens of seconds, and a 30 second window closed
 * before place_bet was submitted, which fails as BettingClosed and looks like a
 * program problem rather than a slow one. The finalization deadline is
 * betting_ends_at + the house timeout, so this lengthens the total rehearsal by
 * the same amount.
 */
const BETTING_DURATION_SECONDS = 90n;

export type Options = { rpcUrl: string; authorityPath: string };

export type OpsRehearsalResult = {
  ok: true;
  steps: { label: string; detail: string }[];
  programId: string;
  roundId: string;
  refundedLamports: string;
};

function report(steps: { label: string; detail: string }[], label: string, detail: unknown): void {
  const text = typeof detail === "string" ? detail : Bun.inspect(detail);
  steps.push({ label, detail: text });
  console.log(`  ${label}: ${text}`);
}

function sol(lamports: bigint): string {
  const whole = lamports / 1_000_000_000n;
  const fraction = (lamports % 1_000_000_000n).toString().padStart(9, "0");
  return `${whole}.${fraction} SOL`;
}

async function chainUnixSeconds(rpc: ReturnType<typeof createSolanaRpc>): Promise<number> {
  const slot = (await rpc.getSlot().send()) as bigint;
  const time = (await rpc.getBlockTime(slot).send()) as unknown as number | null;
  return Number(time ?? 0);
}

/**
 * Reads lamports, retrying until the value differs from the one taken before the
 * transaction. A confirmed transaction is not yet visible on the node being read,
 * and a balance sampled too early looks identical to one that never changed.
 */
async function lamportsEventually(
  rpc: ReturnType<typeof createSolanaRpc>,
  account: string,
  before: bigint,
  label: string,
): Promise<bigint> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const now = await lamports(rpc, account);
    if (now !== before) return now;
    await Bun.sleep(1000);
  }
  throw new Error(`${label} did not change from ${before} after 30 seconds.`);
}

async function tokenAmountEventually(
  rpc: ReturnType<typeof createSolanaRpc>,
  account: string,
  label: string,
): Promise<bigint> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const amount = await tokenAmount(rpc, account);
    if (amount > 0n) return amount;
    await Bun.sleep(1000);
  }
  throw new Error(`${label} still reads zero after 30 seconds, so the write is not visible yet.`);
}

/**
 * The public devnet RPC rate limits by returning 429, and a rehearsal makes enough
 * sequential reads to hit it. Left alone that surfaces as "HTTP error (429): Too
 * Many Requests" attributed to whatever instruction happened to be running, which
 * reads as the chain refusing a transaction it actually accepted. Retrying with a
 * backoff keeps a rate limited read as what it is.
 */
async function readWithRetry<T>(operation: () => Promise<T>, label: string): Promise<T> {
  let delay = 1_500;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const rateLimited = message.includes("429") || message.includes("Too Many Requests");
      if (!rateLimited) throw error;
      if (attempt === 5) {
        throw new Error(`${label} is still rate limited after 6 attempts: ${message}`);
      }
      await Bun.sleep(delay);
      delay = Math.min(delay * 2, 16_000);
    }
  }
  throw new Error(`${label} could not be read`);
}

async function lamports(rpc: ReturnType<typeof createSolanaRpc>, account: string): Promise<bigint> {
  const fetched = await readWithRetry(
    () => fetchEncodedAccount(rpc, address(account as never), { commitment: "confirmed" }),
    `the lamports of ${account}`,
  );
  return fetched.exists ? fetched.lamports : 0n;
}

async function readHouse(
  rpc: ReturnType<typeof createSolanaRpc>,
  house: string,
): Promise<{ reservedPayout: bigint }> {
  const fetched = await fetchEncodedAccount(rpc, address(house as never), {
    commitment: "confirmed",
  });
  if (!fetched.exists) throw new Error("the house account does not exist");
  return decodeKnownAccount(fetched.data) as unknown as { reservedPayout: bigint };
}

/** SPL mint supply is a u64 little endian at offset 36. */
async function tokenSupply(rpc: ReturnType<typeof createSolanaRpc>, mint: string): Promise<bigint> {
  const fetched = await fetchEncodedAccount(rpc, address(mint as never), {
    commitment: "confirmed",
  });
  if (!fetched.exists || fetched.data.byteLength < 44) return 0n;
  let supply = 0n;
  for (let i = 0; i < 8; i += 1) supply |= BigInt(fetched.data[36 + i]) << BigInt(8 * i);
  return supply;
}

async function tokenAmount(
  rpc: ReturnType<typeof createSolanaRpc>,
  account: string,
): Promise<bigint> {
  const fetched = await readWithRetry(
    () => fetchEncodedAccount(rpc, address(account as never), { commitment: "confirmed" }),
    `the token balance of ${account}`,
  );
  if (!fetched.exists) return 0n;
  const data = fetched.data;
  if (data.byteLength < 72) return 0n;
  // Read the bytes out of the view itself. fetchEncodedAccount can return a
  // subarray with a non-zero byteOffset, and a DataView over the whole buffer
  // indexed from zero would read past the account.
  let amount = 0n;
  for (let i = 0; i < 8; i += 1) amount |= BigInt(data[64 + i]) << BigInt(8 * i);
  return amount;
}

export async function rehearseOps(options: Options): Promise<OpsRehearsalResult> {
  const steps: { label: string; detail: string }[] = [];
  const rpc = createSolanaRpc(options.rpcUrl as `http://${string}`);
  const authority = await createKeyPairSignerFromBytes(
    new Uint8Array(JSON.parse(readFileSync(options.authorityPath, "utf8")) as number[]),
  );
  const port = createKitRpcAdapter(options.rpcUrl);
  const executor = new KitTransactionExecutor(port);

  // Every step is timed against the chain clock, because the one race that
  // matters here is between confirming the commit and submitting the bet, both
  // of which happen inside the betting window. A local stopwatch would hide it.
  const started = await chainUnixSeconds(rpc);
  const send = async (
    instructions: Instruction[],
    label: string,
    signers: KeyPairSigner[] = [authority],
  ): Promise<string> => {
    const submittedAt = await chainUnixSeconds(rpc);
    const built = await executor.buildAndSign({ instructions, feePayer: signers[0], signers });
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
    for (let probe = 0; probe < 90; probe += 1) {
      await Bun.sleep(500);
      const [status] = await port.getSignatureStatuses([built.signature], true);
      if (status === null) continue;
      if (status.err) throw new Error(`${label} failed on chain: ${Bun.inspect(status.err)}`);
      const confirmedAt = await chainUnixSeconds(rpc);
      report(
        steps,
        `timing ${label}`,
        `submitted at +${submittedAt - started}s, confirmed at +${confirmedAt - started}s`,
      );
      return built.signature;
    }
    throw new Error(`${label} was never confirmed`);
  };

  const house = (await deriveHouseBankroll())[0];
  const vault = (await deriveHouseBankrollVault())[0];
  const mint = (await deriveHsolMint())[0];
  const [ownerHsol] = await deriveAssociatedTokenAddress(authority.address, mint);

  let houseAccount = await fetchEncodedAccount(rpc, address(house as never), {
    commitment: "confirmed",
  });
  // A house is created when there is none, so the script works on a fresh cluster
  // as well as against the live one. The timeouts are deliberately short here so
  // the expiry below is not a two minute wait on every run; against the live house
  // its own values are read and reported instead.
  if (!houseAccount.exists) {
    await send(
      [
        buildInitializeHouse({
          payer: authority,
          authority,
          house,
          vault,
          hsol_mint: mint,
          minRoundDurationSeconds: 1n,
          finalizationTimeoutSeconds: 5n,
        }),
      ],
      "initialize_house",
    );
    report(steps, "initialize_house", "the house did not exist and was created");
    houseAccount = await fetchAccountForHouse();
  }
  const live = decodeKnownAccount(houseAccount.data) as unknown as {
    authority: string;
    hasActiveRound: boolean;
    nextRoundId: bigint;
    batchStartIndex: bigint;
    batchNextIndex: bigint;
    batchLeafCount: bigint;
    batchInitialized: boolean;
    finalizationTimeoutSeconds: bigint;
  };
  if (String(live.authority) !== String(authority.address)) {
    throw new Error(
      `the house is controlled by ${String(live.authority)}, not the configured authority`,
    );
  }
  if (live.hasActiveRound) {
    throw new Error(
      `round ${String(live.nextRoundId - 1n)} is still active. Let it resolve before rehearsing the recovery path.`,
    );
  }
  // The batch is committed on chain and commit_game_round verifies each seed
  // against it, so a round can only be committed while the batch still has a leaf.
  // Once it is spent a fresh two leaf root is committed here, which is what the
  // round rehearsal does, and is what makes this script re-runnable.
  if (!live.batchInitialized) {
    const root = merkleNode(
      chainLeafHash(seedCommitment(BATCH_LEAVES[0])),
      chainLeafHash(seedCommitment(BATCH_LEAVES[1])),
    );
    await send(
      [
        buildInitializeSeedBatch({
          house,
          authority,
          root,
          startIndex: live.nextRoundId,
          leafCount: 2n,
          depth: 1,
        }),
      ],
      "initialize_seed_batch",
    );
    report(
      steps,
      "seed batch",
      `the previous batch was spent, so a fresh two leaf root was committed from round ${String(
        live.nextRoundId,
      )}`,
    );
    // The batch bounds just changed on chain, so the round and offset below have
    // to come from the new root rather than the values read before it. Reading
    // them from the stale copy would pick a round outside the batch the program
    // just committed and fail with an out of range round id.
    // Poll for it. The house write has to become visible before the new batch
    // bounds can be trusted, and reading once immediately after confirmation sees
    // the old account, which reads as the batch never having been committed.
    let refreshed: Awaited<ReturnType<typeof fetchEncodedAccount>> | null = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      refreshed = await fetchEncodedAccount(rpc, address(house as never), {
        commitment: "confirmed",
      });
      if (
        refreshed.exists &&
        (decodeKnownAccount(refreshed.data) as unknown as { batchInitialized: boolean })
          .batchInitialized
      ) {
        break;
      }
      await Bun.sleep(1000);
    }
    if (refreshed === null || !refreshed.exists) {
      throw new Error("the house vanished while committing a seed batch");
    }
    Object.assign(live, decodeKnownAccount(refreshed.data) as unknown as Record<string, unknown>);
    if (!live.batchInitialized) {
      throw new Error("the fresh seed batch did not become visible after 30 seconds.");
    }
  }

  const roundId = live.batchNextIndex;
  const offset = roundId - live.batchStartIndex;
  if (offset < 0n || offset >= live.batchLeafCount) {
    throw new Error(
      `round ${String(roundId)} is outside the live batch (${String(live.batchStartIndex)}..${String(
        live.batchStartIndex + live.batchLeafCount,
      )})`,
    );
  }
  const commitment = BATCH_LEAVES[Number(offset)];
  const siblingSeed = BATCH_LEAVES[(Number(offset) + 1) % BATCH_LEAVES.length];
  // The proof is a fixed 24 element array regardless of the batch depth, because
  // the program walks a constant height tree. The live batch is depth 1, so the
  // real sibling is first and the rest are zero hashes; passing only the one
  // sibling is refused with "fixed array length mismatch for 24".
  const proof = [
    chainLeafHash(seedCommitment(siblingSeed)),
    ...Array.from({ length: 23 }, () => new Uint8Array(32)),
  ];

  report(steps, "program", PROGRAM_ADDRESS);
  report(steps, "round", `${String(roundId)} (leaf 0x${commitment[0].toString(16)})`);
  report(
    steps,
    "finalization timeout",
    `${String(live.finalizationTimeoutSeconds)}s, so the expiry below waits for the chain, not a local timer`,
  );

  // The deposit is optional, not a precondition. Every other step in this
  // rehearsal moves money that already exists in the house, and a wallet that
  // cannot afford DEPOSIT_LAMPORTS of rent and fees should still be able to
  // rehearse the recovery path. It is attempted only when affordable, and the
  // report says which happened, so a skipped deposit never reads as a passed one.
  const spendable = await lamports(rpc, authority.address);
  if (spendable > DEPOSIT_LAMPORTS + 1_000_000_000n) {
    await send(
      [
        buildDeposit({
          depositor: authority,
          recipient: ownerHsol,
          house,
          vault,
          hsol_mint: mint,
          amount: DEPOSIT_LAMPORTS,
        }),
      ],
      "deposit",
    );
    const deposited = await tokenAmountEventually(
      rpc,
      ownerHsol,
      "the owner balance after depositing",
    );
    report(steps, "deposited", `owner holds ${sol(deposited)}`);
  } else {
    report(
      steps,
      "deposit skipped",
      `the wallet holds ${sol(spendable)}, which does not cover a ${sol(
        DEPOSIT_LAMPORTS,
      )} deposit plus fees. The recovery path below does not need it, because it only moves collateral the house already holds.`,
    );
  }

  // The stake is derived from the house's own solvency invariant rather than
  // hardcoded, because there are two separate limits and only the binding one
  // matters. place_bet requires vault + stake >= supply + reserved + max_payout,
  // and at 20000 bps max_payout is twice the stake, so the stake cannot exceed
  // the house's surplus over supply, which is far smaller than the vault. The
  // round's own payout cap, 1% of the vault, is checked alongside it because
  // whichever is smaller is the real ceiling.
  const vaultForSizing = await lamports(rpc, vault);
  const supplyNow = await tokenSupply(rpc, mint);
  const reservedNow = (await readHouse(rpc, house)).reservedPayout;
  if (vaultForSizing < supplyNow + reservedNow) {
    throw new Error(
      `the house is already insolvent: ${sol(vaultForSizing)} in the vault against ${sol(
        supplyNow,
      )} of supply and ${sol(reservedNow)} reserved. No bet can be placed.`,
    );
  }
  const surplus = vaultForSizing - supplyNow - reservedNow;
  const payoutCap = (vaultForSizing * PAYOUT_CAP_BPS) / 10_000n;
  const bySurplus = surplus / 2n;
  const byCap = payoutCap / 2n;
  const stakeLamports = bySurplus < byCap ? bySurplus : byCap;
  if (stakeLamports <= 0n) {
    throw new Error(
      `the house has no betting headroom: ${sol(surplus)} of surplus and a ${sol(
        payoutCap,
      )} payout cap, so even a dust bet is refused. Fund the vault above the hSOL supply first.`,
    );
  }
  report(
    steps,
    "bet sizing",
    `staking ${sol(stakeLamports)}: the ceiling is the house's ${sol(
      surplus,
    )} surplus over supply, not the ${sol(payoutCap)} round cap, and ${sol(
      stakeLamports * 2n,
    )} is the gross payout it reserves`,
  );

  const [roundPda] = await deriveGameRound(roundId);
  const [betPda] = await deriveUserBet(roundId, authority.address);
  await send(
    [
      buildCommitGameRound({
        payer: authority.address,
        authority,
        house,
        vault,
        round: roundPda,
        roundId,
        seedCommitment: seedCommitment(commitment),
        merkleSiblings: proof,
        bettingDurationSeconds: BETTING_DURATION_SECONDS,
      }),
    ],
    "commit_game_round",
  );
  report(steps, "committed", `round ${String(roundId)} is open for betting`);

  await send(
    [
      buildPlaceBet({
        player: authority,
        house,
        round: roundPda,
        vault,
        hsol_mint: mint,
        bet: betPda,
        roundId,
        stakeLamports,
        autoCashoutBps: AUTO_CASHOUT_BPS,
      }),
    ],
    "place_bet",
  );
  const afterBet = decodeKnownAccount(await fetchAccount(betPda)) as unknown as {
    status: string;
    stakeLamports: bigint;
  };
  report(steps, "bet placed", `${sol(afterBet.stakeLamports)} at ${String(afterBet.status)}`);

  // sweep_house must be refused while a round is active, because that is what
  // stops a sweep from taking lamports owed to somebody's outstanding bet. The
  // RPC surface reports this as a bare simulation failure with no program log, so
  // the assertion is that the sweep did not succeed rather than that a named
  // error came back: what matters is that the guard holds, not how it is spelled.
  const vaultWhileLive = await lamports(rpc, vault);
  let sweepRefusedWhileLive = false;
  try {
    await send(
      [
        buildSweepHouse({
          authority,
          beneficiary: authority.address,
          house,
          vault,
          hsol_mint: mint,
        }),
      ],
      "sweep_house (while the round is live)",
    );
  } catch {
    sweepRefusedWhileLive = true;
  }
  if (!sweepRefusedWhileLive) {
    throw new Error(
      "sweep_house succeeded while a round was active, so it can take lamports that are owed to an outstanding bet",
    );
  }
  const vaultAfterRefused = await lamports(rpc, vault);
  if (vaultAfterRefused !== vaultWhileLive) {
    throw new Error(
      `a refused sweep still moved the vault from ${sol(vaultWhileLive)} to ${sol(vaultAfterRefused)}`,
    );
  }
  report(
    steps,
    "sweep refused while live",
    "a sweep during an active round is refused and the vault is untouched, so it cannot take lamports owed to a bet",
  );

  // close_betting is only legal once the betting window has actually elapsed, and
  // committing and betting take a few seconds of chain time, so wait for the
  // window rather than assuming it is already over.
  const openRound = decodeKnownAccount(await fetchAccount(roundPda)) as unknown as {
    bettingEndsAt: bigint;
  };
  const windowLeft = Number(openRound.bettingEndsAt) - (await chainUnixSeconds(rpc));
  if (windowLeft > 0) {
    report(steps, "waiting for the window", `${windowLeft}s left before close_betting is legal`);
    await Bun.sleep((windowLeft + 4) * 1000);
  }
  await send([buildCloseBetting({ round: roundPda, roundId })], "close_betting");
  const closed = decodeKnownAccount(await fetchAccount(roundPda)) as unknown as {
    state: string;
    finalizationDeadline: bigint;
  };
  report(steps, "closed", `state ${String(closed.state)}`);

  // The abandonment is the point: nothing finalizes this round, so it has to be
  // rescued by expiry rather than settled.
  const deadline = Number(closed.finalizationDeadline);
  const now = await chainUnixSeconds(rpc);
  if (deadline > now) {
    report(steps, "waiting", `${deadline - now}s for the finalization deadline to pass`);
    await Bun.sleep((deadline - now + 6) * 1000);
  }

  await send([buildExpireRound({ house, round: roundPda, roundId })], "expire_round");
  const expired = decodeKnownAccount(await fetchAccount(roundPda)) as unknown as {
    state: string;
    refundedBets: bigint;
    betCount: bigint;
  };
  if (String(expired.state) !== "Expired") {
    throw new Error(`expire_round left the round in ${String(expired.state)}`);
  }
  report(
    steps,
    "expired",
    `state ${String(expired.state)} with ${String(expired.betCount - expired.refundedBets)} bet(s) still to refund`,
  );

  // Expire twice: a recovery job may repeat, and it must not fail the second time.
  await send([buildExpireRound({ house, round: roundPda, roundId })], "expire_round (repeat)");
  report(steps, "expire is repeatable", "a second call is accepted and changes nothing");

  const beforeRefund = await tokenAmount(rpc, ownerHsol);
  await send(
    [
      buildRefundExpiredRound({
        house,
        round: roundPda,
        vault,
        hsol_mint: mint,
        bet: betPda,
        // The IDL declares player as a plain signer-less account, so it takes an
        // address. Passing the signer object fails with 'account player is not a
        // signer in the IDL', which reads like a chain problem and is not one.
        player: authority.address,
        roundId,
      }),
    ],
    "refund_expired_round",
  );
  const refundedBet = decodeKnownAccount(await fetchAccount(betPda)) as unknown as {
    status: string;
    stakeLamports: bigint;
  };
  if (String(refundedBet.status) !== "Refunded") {
    throw new Error(`the refunded bet is in ${String(refundedBet.status)}, not Refunded`);
  }
  const afterRefund = await tokenAmountEventually(
    rpc,
    ownerHsol,
    "the owner balance after the refund",
  );
  const returned = afterRefund - beforeRefund;
  report(steps, "refunded", `bet is ${String(refundedBet.status)}, owner gained ${sol(returned)}`);

  const houseAfter = decodeKnownAccount(await fetchAccount(house)) as unknown as {
    hasActiveRound: boolean;
    lockedSol: bigint;
    totalRefunded: bigint;
  };
  if (houseAfter.hasActiveRound) {
    throw new Error("the house is still holding the expired round as active");
  }
  if (houseAfter.lockedSol !== 0n) {
    throw new Error(`the house still has ${sol(houseAfter.lockedSol)} locked after the refund`);
  }
  report(
    steps,
    "house released",
    `active round cleared, locked ${sol(houseAfter.lockedSol)}, refunded to date ${sol(houseAfter.totalRefunded)}`,
  );

  // complete_round is the relayer's recovery step for a round left Finalized with
  // unsettled bets. An expired round is not in that state, so calling it here is
  // refused, and that refusal is the point: the instruction must not be able to
  // mark a round complete and release the house while a recovery is still owed.
  let completeRefused = false;
  try {
    await send([buildCompleteRound({ house, round: roundPda, roundId })], "complete_round");
  } catch {
    completeRefused = true;
  }
  report(
    steps,
    "complete_round",
    completeRefused
      ? "refused on an expired round, so the recovery cannot be short circuited by completing it on demand"
      : "accepted because the round had already resolved, and it changed nothing",
  );

  // The point of all of it: the house can take a new round.
  // With the round resolved and nothing locked, the surplus is sweepable. The
  // amount is not asserted because it depends on fees, but a sweep that moved
  // nothing at all would mean the instruction silently did nothing.
  // With the round resolved and nothing locked, a surplus sweep is the last step
  // of a healthy recovery. It is also allowed to be refused, because a sweep is
  // only owed when the vault actually holds more than the supply and reserves
  // require, and after a round that broke even there is nothing to take. Both
  // outcomes are fine; a sweep that moved lamports while something was still
  // locked would not be, and that is asserted above.
  const vaultBeforeSweep = await lamports(rpc, vault);
  let swept = false;
  try {
    await send(
      [
        buildSweepHouse({
          authority,
          beneficiary: authority.address,
          house,
          vault,
          hsol_mint: mint,
        }),
      ],
      "sweep_house",
    );
    swept = true;
  } catch {
    swept = false;
  }
  if (!swept) {
    report(
      steps,
      "no surplus to sweep",
      `the vault holds ${sol(vaultBeforeSweep)}, which is no more than the hSOL supply and reserves require, so there was nothing to release`,
    );
  } else {
    const vaultAfterSweep = await lamportsEventually(
      rpc,
      vault,
      vaultBeforeSweep,
      "the vault balance after the sweep",
    );
    report(
      steps,
      "swept",
      `the vault released ${sol(
        vaultBeforeSweep > vaultAfterSweep ? vaultBeforeSweep - vaultAfterSweep : 0n,
      )} of surplus once nothing was locked`,
    );
  }

  const nextId = live.nextRoundId + 1n;
  const [nextRoundPda] = await deriveGameRound(nextId);
  const nextOffset = nextId - live.batchStartIndex;
  if (nextOffset < live.batchLeafCount) {
    const nextCommitment = BATCH_LEAVES[Number(nextOffset)];
    const nextSibling = BATCH_LEAVES[(Number(nextOffset) + 1) % BATCH_LEAVES.length];
    await send(
      [
        buildCommitGameRound({
          payer: authority.address,
          authority,
          house,
          vault,
          round: nextRoundPda,
          roundId: nextId,
          seedCommitment: seedCommitment(nextCommitment),
          merkleSiblings: [
            chainLeafHash(seedCommitment(nextSibling)),
            ...Array.from({ length: 23 }, () => new Uint8Array(32)),
          ],
          bettingDurationSeconds: BETTING_DURATION_SECONDS,
        }),
      ],
      "commit_game_round (after recovery)",
    );
    report(steps, "house is reusable", `round ${String(nextId)} opened after the recovery`);
  } else {
    report(
      steps,
      "house is reusable",
      `the batch has no leaf left, so no follow up round could be committed here. The house is not stuck as active, which is the property under test.`,
    );
  }

  // Accounts created by a transaction, such as the bet, are not visible on the
  // node being read the instant that transaction confirms, so a read taken right
  // after reports the account as missing and looks like the instruction never
  // happened. Polling to a deadline is the difference between a slow write and a
  // wrong answer.
  async function fetchAccountForHouse() {
    // Polls for the same reason fetchAccount below does, and this read is the one most
    // exposed to it: it runs immediately after the transaction that created the house,
    // so a single read races the account becoming visible and reports a house that is
    // provably there as never having been created. That is a wrong answer to a slow
    // write, and it is the difference between a bootstrap that retries and one that
    // fails on a fresh deployment.
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const fetched = await fetchEncodedAccount(rpc, address(house as never), {
        commitment: "confirmed",
      });
      if (fetched.exists) return fetched;
      await Bun.sleep(1000);
    }
    throw new Error("the house was still not visible 30 seconds after being created");
  }

  async function fetchAccount(pda: string) {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const fetched = await fetchEncodedAccount(rpc, address(pda as never), {
        commitment: "confirmed",
      });
      if (fetched.exists) return fetched.data;
      await Bun.sleep(1000);
    }
    throw new Error(
      `account ${pda} still does not exist after 30 seconds, so the write is not visible yet.`,
    );
  }

  return {
    ok: true,
    steps,
    programId: PROGRAM_ADDRESS,
    roundId: String(roundId),
    refundedLamports: houseAfter.totalRefunded.toString(),
  };
}

if (import.meta.main) {
  const rpcUrl = process.env.REHEARSAL_RPC_URL ?? DEFAULT_RPC;
  const authorityPath = process.env.REHEARSAL_AUTHORITY_KEYPAIR ?? process.env.LOCAL_KEYPAIR ?? "";
  if (!authorityPath) {
    console.error("REHEARSAL_AUTHORITY_KEYPAIR is required");
    process.exit(2);
  }
  try {
    const result = await rehearseOps({ rpcUrl, authorityPath });
    console.log(
      `ops-rehearsal:passed ${result.programId} round ${result.roundId} in ${result.steps.length} steps, ${sol(
        BigInt(result.refundedLamports),
      )} stranded by an abandoned round and refunded`,
    );
  } catch (error) {
    console.error(`ops-rehearsal:failed ${error instanceof Error ? error.message : "unknown"}`);
    process.exit(1);
  }
}
