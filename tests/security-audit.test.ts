import { describe, expect, test } from "bun:test";

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

import {
  BPS_DENOMINATOR,
  buildMerkleLevelsFromCommitments,
  EventSequencer,
  firstSeed,
  merkleRootFromLevels,
  nextSeed,
  proofFromLevels,
  SequenceReducer,
  seedCommitment,
  validateServerEvent,
  verifyMerkleProof,
} from "@crashooor/protocol";
import {
  MIN_WITHDRAWAL_COOLDOWN_SECONDS,
  WITHDRAWAL_COOLDOWN_SECONDS,
  withdrawalCooldownSeconds,
  withdrawalIsUnlocked,
  withdrawalUnlockAt,
} from "../packages/protocol/src/withdrawal";
import {
  ChainReconciler,
  materializeIntent,
  planRelaySteps,
  RoundController,
} from "../services/engine/src";
import {
  bet,
  COMMITMENT,
  chainView,
  NOW_MS,
  PREIMAGE,
  round,
  runtimeWithOutcome,
} from "../services/engine/test/fixtures";
import {
  ChainInstructionResolver,
  type JobAction,
  type JobRecord,
  JobStore,
  PlayerSignerMismatchError,
  type PlayerSignerProvider,
  PlayerSignerUnavailableError,
  Relayer,
} from "../services/relayer/src";

const seed = new Uint8Array(32).fill(7);
const commitment = seedCommitment(seed);
const testRoot = new Uint8Array(32).fill(4);

function testOutcome(crashBps = 20_000n, crashTimeMillis = 100n) {
  return {
    outcomeU: 1n,
    crashBps,
    instantCrash: false,
    crashTimeMillis,
  };
}

function committedController(
  cap = 10_000n,
  expirationDeadlineMs: number | null = null,
  start = true,
) {
  const controller = new RoundController({
    requireMerkleProof: false,
    now: () => 0,
    outcome: () => testOutcome(),
  });
  controller.commit({
    roundId: 1n,
    seedCommitment: commitment,
    merkleRoot: testRoot,
    merkleDepth: 24,
    merkleTreeSize: 1n << 24n,
    payoutCapLamports: cap,
    expirationDeadlineMs,
  });
  if (start) controller.start(seed, 0);
  return controller;
}

function finalize(controller: RoundController): void {
  controller.requestFinalization(100);
  controller.confirmFinalizedFromChain({
    roundId: 1n,
    instruction: "finalize_round",
    status: "finalized",
    signature: "finalize-signature",
    observedAtMs: 101,
  });
}

describe("adversarial protocol security", () => {
  test("rejects crash fields before finalization and keeps controller snapshots hidden", () => {
    const sequencer = new EventSequencer("security", "leader", "devnet", "program", () => 0);
    const leaked = sequencer.next("round_ready_to_finalize", "1", {
      round_id: "1",
      phase: "awaiting_finalization",
      start_server_time_ms: 0,
      elapsed_ms: "100",
      tick: "2",
      curve_rate: "0.06",
      tick_period_ms: "50",
      curve_version: "curve-exp-0.06-v1",
      finalization_required: true,
      crash_bps: "20000",
    });
    expect(() => validateServerEvent(leaked)).toThrow("crash point cannot be exposed");

    const controller = committedController();
    expect(controller.snapshotRound().crashBps).toBeNull();
    expect(controller.snapshotData().crash_bps).toBeNull();
    expect(controller.snapshotData().crash_time_millis).toBeNull();
  });

  test("requires the engine to request finalization before accepting chain confirmation", () => {
    const controller = committedController();
    expect(() =>
      controller.confirmFinalizedFromChain({
        roundId: 1n,
        instruction: "finalize_round",
        status: "finalized",
        signature: "premature",
      }),
    ).toThrow("not requested");
    controller.requestFinalization(100);
    expect(
      controller.confirmFinalizedFromChain({
        roundId: 1n,
        instruction: "finalize_round",
        status: "finalized",
        signature: "confirmed",
      }).phase,
    ).toBe("finalized");
  });

  test("deduplicates replayed events and requests a fresh snapshot after reconnect", () => {
    const reducer = new SequenceReducer();
    const first = new EventSequencer("stream-a", "leader", "devnet", "program", () => 0);
    reducer.apply(first.next("snapshot", null, { round: null }));
    reducer.apply(
      first.next("round_committed", "1", {
        phase: "betting",
        seed_commitment: "a".repeat(64),
        merkle_root: "b".repeat(64),
        merkle_depth: 0,
        merkle_tree_size: "1",
      }),
    );
    reducer.apply(
      first.next("round_running", "1", {
        phase: "running",
        start_server_time_ms: 0,
        curve_version: "curve-exp-0.06-v1",
      }),
    );
    const ready = first.next("round_ready_to_finalize", "1", {
      round_id: "1",
      phase: "awaiting_finalization",
      start_server_time_ms: 0,
      elapsed_ms: "100",
      tick: "2",
      curve_rate: "0.06",
      tick_period_ms: "50",
      curve_version: "curve-exp-0.06-v1",
      finalization_required: true,
    });
    expect(reducer.apply(ready).accepted).toBe(true);
    const duplicate = reducer.apply(ready);
    expect(duplicate.accepted).toBe(false);
    expect(duplicate.duplicate).toBe(true);
    const finalized = first.next("round_finalized", "1", {
      phase: "finalized",
      crash_bps: "20000",
      crash_time_millis: "100",
    });
    expect(reducer.apply(finalized).accepted).toBe(true);

    const second = new EventSequencer("stream-b", "leader", "devnet", "program", () => 1);
    const reconnect = reducer.apply(second.next("snapshot", null, { round: null }));
    expect(reconnect.accepted).toBe(true);
    expect(reconnect.state.streamId).toBe("stream-b");
  });

  test("keeps a signed transaction idempotent across a wallet disconnect and phase reconciliation", async () => {
    const store = new JobStore();
    const enqueued = store.enqueue(
      {
        idempotencyKey: "wallet-action",
        action: "place_bet",
        roundId: 1n,
        player: "wallet",
        payload: { stake: "10" },
      },
      0,
    );
    const claimed = store.claimNext(0);
    if (!claimed) throw new Error("expected a claimed job");
    const signed = store.markSigned(claimed, {
      signature: "wallet-signature",
      blockhash: "blockhash",
      lastValidBlockHeight: 100n,
      transaction: "base64",
    });
    const reconnect = store.enqueue({
      idempotencyKey: enqueued.idempotencyKey,
      action: "place_bet",
      roundId: 1n,
      player: "wallet",
      payload: { stake: "10" },
    });
    expect(reconnect.status).toBe("submitted");
    expect(reconnect.signature).toBe(signed.signature);
    expect(store.get(enqueued.idempotencyKey)?.status).toBe("submitted");
  });

  test("does not let stale capacity or an inexact reserve exceed the round cap", () => {
    const controller = committedController(6n, null, false);
    controller.applyBet({ roundId: 1n, stakeLamports: 3n, autoCashoutBps: 20_000n });
    expect(() =>
      controller.applyBet({ roundId: 1n, stakeLamports: 1n, autoCashoutBps: 20_000n }),
    ).toThrow("cap");
    expect(controller.snapshotRound().reservedPayoutLamports).toBe(6n);
    expect(controller.snapshotRound().reservedPayoutLamports).toBe(
      controller.snapshotRound().payoutCapLamports,
    );
  });

  test("uses the exact 24 hour withdrawal boundary by default", () => {
    expect(WITHDRAWAL_COOLDOWN_SECONDS).toBe(86_400);
    const requestedAt = 1_000n;
    const unlockAt = withdrawalUnlockAt(requestedAt);
    expect(unlockAt - requestedAt).toBe(BigInt(WITHDRAWAL_COOLDOWN_SECONDS));
    expect(withdrawalIsUnlocked(requestedAt, unlockAt - 1n)).toBe(false);
    expect(withdrawalIsUnlocked(requestedAt, unlockAt)).toBe(true);
  });

  test("honours a shortened cooldown but refuses one under the program floor", () => {
    // The cooldown is per request, so the client mirror has to take it rather
    // than assuming the 24 hour default.
    const requestedAt = 1_000n;
    const short = withdrawalUnlockAt(requestedAt, 120n);
    expect(short - requestedAt).toBe(120n);
    expect(withdrawalIsUnlocked(requestedAt, short - 1n, 120n)).toBe(false);
    expect(withdrawalIsUnlocked(requestedAt, short, 120n)).toBe(true);

    // Below the floor the program rejects the request outright, so the mirror
    // must refuse too rather than happily predicting an unlock the chain will
    // never allow.
    for (const tooShort of [0, 1, 59]) {
      expect(() => withdrawalUnlockAt(requestedAt, tooShort)).toThrow();
    }
    expect(MIN_WITHDRAWAL_COOLDOWN_SECONDS).toBe(60);
  });

  test("recovers the cooldown a request was created under", () => {
    const requestedAt = 1_700_000_000n;
    for (const cooldown of [60n, 120n, 3_600n, BigInt(WITHDRAWAL_COOLDOWN_SECONDS)]) {
      const unlockAt = withdrawalUnlockAt(requestedAt, cooldown);
      expect(withdrawalCooldownSeconds(requestedAt, unlockAt)).toBe(cooldown);
    }
    expect(() => withdrawalCooldownSeconds(1_000n, 999n)).toThrow();
  });

  test("conserves aggregate stake, payout, reserve, and house PnL", () => {
    const controller = committedController(100n, null, false);
    controller.applyBankroll({ vaultLamports: 100n });
    controller.applyBet({ roundId: 1n, stakeLamports: 10n, autoCashoutBps: 2n * BPS_DENOMINATOR });
    controller.applyBet({ roundId: 1n, stakeLamports: 10n, autoCashoutBps: 2n * BPS_DENOMINATOR });
    controller.start(seed, 0);
    finalize(controller);
    controller.applySettlement({
      grossPayoutLamports: 20n,
      stakeLamports: 10n,
      reservedPayoutLamports: 20n,
    });
    controller.applySettlement({
      grossPayoutLamports: 20n,
      stakeLamports: 10n,
      reservedPayoutLamports: 20n,
    });
    const round = controller.snapshotRound();
    const bankroll = controller.bankrollProjection;
    expect(round.reservedPayoutLamports).toBe(0n);
    expect(bankroll.reservedPayoutLamports).toBe(0n);
    expect(bankroll.totalStakeLamports).toBe(20n);
    expect(bankroll.totalPaidLamports).toBe(40n);
    expect(bankroll.housePnlLamports).toBe(-20n);
    expect(round.settledBets).toBe(2n);
    expect(controller.settle().phase).toBe("settled");
  });

  test("allows exactly one terminal refund for an expired round", () => {
    const controller = new RoundController({ requireMerkleProof: false, now: () => 0 });
    controller.commit({
      roundId: 1n,
      seedCommitment: commitment,
      merkleRoot: testRoot,
      merkleDepth: 24,
      merkleTreeSize: 1n << 24n,
      payoutCapLamports: 100n,
      expirationDeadlineMs: 86_400_000,
    });
    controller.applyBet({ roundId: 1n, stakeLamports: 10n, autoCashoutBps: 2n * BPS_DENOMINATOR });
    expect(() => controller.expire(86_399_999)).toThrow("deadline");
    expect(controller.expire(86_400_000).phase).toBe("expired");
    controller.applyRefund(10n, 20n);
    expect(controller.bankrollProjection.totalRefundedLamports).toBe(10n);
    expect(() => controller.applyRefund(10n, 20n)).toThrow("pending bets");
  });

  test("rejects Merkle root, direction, and seed-chain mutation", () => {
    const leaves = [
      new Uint8Array(32).fill(1),
      new Uint8Array(32).fill(2),
      new Uint8Array(32).fill(3),
      new Uint8Array(32).fill(4),
    ];
    const levels = buildMerkleLevelsFromCommitments(leaves);
    const root = merkleRootFromLevels(levels);
    const proof = proofFromLevels(levels, 2, 2);
    expect(verifyMerkleProof(leaves[2], proof, 2, 2, root)).toBe(true);
    expect(verifyMerkleProof(leaves[2], proof, 2, 3, root)).toBe(false);
    expect(verifyMerkleProof(leaves[2], proof, 2, 2, new Uint8Array(32).fill(9))).toBe(false);
    const s0 = firstSeed(new TextEncoder().encode("crash_bankroll/seed_chain/v1"), seed);
    const s1 = nextSeed(new TextEncoder().encode("crash_bankroll/seed_chain/v1"), s0);
    expect(s0).not.toEqual(s1);
    const controller = new RoundController({ requireMerkleProof: false });
    controller.commit({
      roundId: 1n,
      seedCommitment: commitment,
      merkleRoot: testRoot,
      merkleDepth: 24,
      merkleTreeSize: 1n << 24n,
      payoutCapLamports: 100n,
    });
    expect(() => controller.start(s1, 0)).toThrow("commitment");
  });

  test("preserves unknown RPC broadcast outcomes without a duplicate rebuild", async () => {
    const store = new JobStore();
    let builds = 0;
    const relayer = new Relayer({
      store,
      rpc: {
        getLatestBlockhash: async () => ({ blockhash: "hash", lastValidBlockHeight: 20n }),
        getBlockHeight: async () => 100n,
        getSlot: async () => 5n,
        getSignatureStatuses: async () => [null],
        sendTransaction: async () => {
          throw new Error("RPC connection reset after broadcast");
        },
        getTransaction: async () => null,
        getRecentPrioritizationFees: async () => [],
        getSignaturesForAddress: async () => [],
        getAccountInfo: async () => null,
      },
      executor: {
        buildAndSign: async () => {
          builds += 1;
          return {
            signature: "signature",
            blockhash: "hash",
            lastValidBlockHeight: 20n,
            transaction: "base64",
          };
        },
      },
      resolver: { resolve: async () => ({ instructions: [], feePayer: {} as never, signers: [] }) },
      now: () => 100,
      sleep: async () => undefined,
    });
    store.enqueue(
      { idempotencyKey: "unknown", action: "close_betting", roundId: 1n, payload: {} },
      0,
    );
    const claimed = store.claimNext(0);
    if (!claimed) throw new Error("expected a claimed job");
    const result = await relayer.processJob(claimed);
    expect(result.status).toBe("submitted");
    expect(result.errorCode).toBe("broadcast_outcome_unknown");
    expect(builds).toBe(1);
    expect((await relayer.processJob(result)).status).toBe("expired_unknown");
    expect(builds).toBe(1);
  });
});

describe("cross service relay and reconciliation safety", () => {
  const authority = {
    address: "CAsUb3Wt8Hxm1mnzuTkzH7M1KPmtJheEHYB7oGJkvJUo",
    signBytes: async () => new Uint8Array(64),
  } as never;
  const player = "C8cGhS5iox7HAGMQFjcw4zMeD8xY1w7Us3qKh9rGkief";
  const otherPlayer = "BZn6YL4Xc3ES82KfwnuRic1F1AyZQNHHFWcnpoEMuK95";

  const echoPlayerSigners: PlayerSignerProvider = {
    signerFor: async (_job, requested) =>
      ({ address: requested, signBytes: async () => new Uint8Array(64) }) as never,
  };

  function relayJob(action: JobAction, overrides: Partial<JobRecord> = {}): JobRecord {
    return {
      idempotencyKey: `audit-${action}`,
      action,
      roundId: null,
      player: null,
      payload: {},
      status: "processing",
      attempts: 1,
      nextAttemptAt: 0,
      signature: null,
      blockhash: null,
      lastValidBlockHeight: null,
      signedTransaction: null,
      observedSlot: null,
      confirmationStatus: null,
      errorCode: null,
      createdAt: 0,
      updatedAt: 0,
      ...overrides,
    };
  }

  test("never signs a player action with the relay authority", async () => {
    const resolver = new ChainInstructionResolver({ authority });
    for (const action of ["place_bet", "deposit", "request_withdraw", "withdraw"] as const) {
      const job = relayJob(action, {
        player,
        roundId: "1",
        payload: action === "place_bet" ? { amount: 10, auto_cashout_bps: 0 } : { amount: 10 },
      });
      await expect(resolver.resolve(job)).rejects.toBeInstanceOf(PlayerSignerUnavailableError);
    }
  });

  test("refuses a player signer that is not the job player", async () => {
    const resolver = new ChainInstructionResolver({
      authority,
      playerSigners: { signerFor: async () => ({ address: otherPlayer }) as never },
    });
    await expect(
      resolver.resolve(relayJob("deposit", { player, payload: { amount: 10 } })),
    ).rejects.toBeInstanceOf(PlayerSignerMismatchError);
  });

  test("keeps the authority out of player signed slots", async () => {
    const built = await new ChainInstructionResolver({
      authority,
      playerSigners: echoPlayerSigners,
    }).resolve(relayJob("deposit", { player, payload: { amount: 10 } }));
    const signers = (built.instructions[0].accounts ?? [])
      .map((account) => (account as unknown as { signer?: { address: string } }).signer?.address)
      .filter((value): value is string => typeof value === "string");
    expect(signers).toEqual([player]);
    expect(signers).not.toContain(authority.address);
  });

  test("plans work the relayer can actually sign", async () => {
    const view = chainView({
      round: round({ state: "Finalized", betCount: 1n }),
      bets: [bet()],
      unixSeconds: 2_500,
    });
    const resolver = new ChainInstructionResolver({ authority, playerSigners: echoPlayerSigners });
    const steps = planRelaySteps(view);
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) {
      const intent = await materializeIntent(step, view, async () => null);
      expect(intent).not.toBeNull();
      const built = await resolver.resolve(
        relayJob(step.kind, {
          roundId: intent?.roundId ?? null,
          player: intent?.player,
          payload: intent?.payload ?? {},
        }),
      );
      expect(built.instructions).toHaveLength(1);
    }
  });

  test("never reveals a round without finalized chain evidence", async () => {
    const view = chainView({
      round: round({ state: "Finalized" }),
      unixSeconds: 2_500,
    });
    const runtime = runtimeWithOutcome();
    const withoutEvidence = new ChainReconciler({
      runtime: runtime as never,
      read: async () => view,
      finalizationEvidence: async () => null,
      seed: (commitment) => (equalBytes(commitment, COMMITMENT) ? PREIMAGE : null),
      now: () => NOW_MS,
    });
    expect((await withoutEvidence.reconcile()).steps).toContain("awaiting_evidence");
    expect(runtime.current?.phase).not.toBe("finalized");

    const merelyConfirmed = new ChainReconciler({
      runtime: runtimeWithOutcome() as never,
      read: async () => view,
      finalizationEvidence: async (roundId) => ({
        roundId,
        instruction: "finalize_round",
        status: "confirmed",
        signature: "sig",
      }),
      seed: (commitment) => (equalBytes(commitment, COMMITMENT) ? PREIMAGE : null),
      now: () => NOW_MS,
    });
    await expect(merelyConfirmed.reconcile()).rejects.toThrow(/invalid finalization/);
  });

  test("never starts a curve the engine cannot derive", async () => {
    const runtime = runtimeWithOutcome();
    const reconciler = new ChainReconciler({
      runtime: runtime as never,
      read: async () =>
        chainView({ round: round({ state: "AwaitingFinalization" }), unixSeconds: 2_500 }),
      finalizationEvidence: async () => null,
      seed: () => null,
      now: () => NOW_MS,
    });
    const outcome = await reconciler.reconcile();
    expect(outcome.steps).toContain("awaiting_seed");
    expect(runtime.current?.phase).toBe("betting");
    expect(runtime.current?.crashBps).toBeNull();
  });
});
