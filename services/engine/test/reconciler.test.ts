import { describe, expect, test } from "bun:test";
import type { DecodedUserBet } from "@crashooor/chain";
import type { ChainView } from "../src/observer";
import { ChainReconciler, type ReconcilerRuntime } from "../src/reconciler";
import { EngineRuntime } from "../src/runtime";
import { type FinalizationObservation, RoundController } from "../src/state";
import {
  bet,
  COMMITMENT,
  finalizationEvidence as evidence,
  NOW_MS,
  PREIMAGE,
  ROOT,
  round,
  SIBLING,
  spyRuntime,
  chainView as view,
} from "./fixtures";

function reconciler(
  snapshot: ChainView,
  finalization: FinalizationObservation | null = evidence(),
  options: { runtime?: ReconcilerRuntime; seed?: Uint8Array | null } = {},
) {
  const live =
    options.runtime ??
    (new EngineRuntime({ now: () => 1_500_000 }) as unknown as ReconcilerRuntime);
  return {
    runtime: live,
    reconciler: new ChainReconciler({
      runtime: live,
      read: async () => snapshot,
      finalizationEvidence: async () => finalization,
      seed: () => (options.seed === undefined ? PREIMAGE : options.seed),
      now: () => NOW_MS,
    }),
  };
}

describe("expired chain rounds", () => {
  test("the reconciler drives an expired chain round into refunds", async () => {
    // Regression. The observer emits refund steps for an Expired round, but the
    // reconciler returned awaiting_finalization for any state that was not
    // Finalized or Completed, so it never reached the expired phase and never
    // released the engine's locked stake. refundBet refuses unless the round is
    // already expired, so the engine would have held the stake indefinitely.
    const runtime = new EngineRuntime({
      controller: new RoundController({ requireMerkleProof: false, now: () => 1_000 }),
    });
    runtime.commitRound({
      roundId: 4n,
      seedCommitment: COMMITMENT,
      merkleRoot: ROOT,
      merkleDepth: 1,
      merkleTreeSize: 2n,
      payoutCapLamports: 30n,
      expirationDeadlineMs: 2_000,
      merkleProof: [SIBLING],
      merkleLeafIndex: 0n,
    });
    runtime.applyBet({ roundId: 4n, stakeLamports: 10n, autoCashoutBps: 20_000n });
    expect((runtime.snapshotData().bankroll as Record<string, string>).locked).toBe("10");

    const expiredView = view({
      round: round({ state: "Expired" }),
      bets: [bet({ roundId: 4n, stakeLamports: 10n, maxPayoutLamports: 20n, status: "Pending" })],
    });
    const { reconciler: chain } = reconciler(expiredView, null, {
      runtime: runtime as unknown as ReconcilerRuntime,
    });

    // One pass expires the round and refunds the pending bet.
    const first = await chain.reconcile();
    expect(first.steps).toContain("expired");
    expect(first.steps).toContain("refunded");
    expect(runtime.current?.phase).toBe("expired");
    const after = runtime.snapshotData().bankroll as Record<string, string>;
    expect(after.locked).toBe("0");
    expect(after.reserved).toBe("0");
    expect(runtime.current?.refundedBets).toBe(1n);

    // The chain view still shows the bet as Pending because our snapshot is
    // static. The engine is ahead of it, and the controller refuses a second
    // refund, so the reconciler must report and wait rather than throw.
    const stale = await chain.reconcile();
    expect(stale.steps).not.toContain("refunded");
    expect(stale.steps).toContain("awaiting_finalization");
  });

  test("the engine can drive a round to expired and release the stake", () => {
    // Regression: the engine had no public path to the expired phase. The
    // controller could expire and the runtime could refund, but nothing on
    // EngineRuntime reached controller.expire, so a round the chain expired
    // would leave the engine holding locked stake forever with no way to release
    // it, even though the observer correctly emitted refund steps.
    const runtime = new EngineRuntime({
      controller: new RoundController({ requireMerkleProof: false, now: () => 1_000 }),
    });
    runtime.commitRound({
      roundId: 4n,
      seedCommitment: COMMITMENT,
      merkleRoot: ROOT,
      merkleDepth: 1,
      merkleTreeSize: 2n,
      payoutCapLamports: 30n,
      expirationDeadlineMs: 2_000,
      merkleProof: [SIBLING],
      merkleLeafIndex: 0n,
    });
    runtime.applyBet({ roundId: 4n, stakeLamports: 10n, autoCashoutBps: 20_000n });

    const bankrollBefore = runtime.snapshotData().bankroll as Record<string, string>;
    expect(bankrollBefore?.locked).toBe("10");
    expect(bankrollBefore?.reserved).toBe("20");

    // The deadline has not elapsed yet, so expiring must refuse.
    expect(() => runtime.expireRound(1_999)).toThrow("deadline");

    const expired = runtime.expireRound(2_000);
    expect(expired.phase).toBe("expired");

    runtime.refundBet(10n, 20n);
    const after = runtime.snapshotData().bankroll as Record<string, string>;
    expect(after?.locked).toBe("0");
    expect(after?.reserved).toBe("0");
    expect(runtime.current?.refundedBets).toBe(1n);
  });
});

describe("chain reconciler", () => {
  test("commits a round the engine has not seen without starting the curve", async () => {
    const { reconciler: engine, runtime } = reconciler(view());
    const outcome = await engine.reconcile();
    expect(outcome.steps).toEqual(["committed", "ignored"]);
    expect(runtime.current?.roundId).toBe(4n);
    expect(runtime.current?.phase).toBe("betting");
  });

  test("verifies the on chain proof when committing", async () => {
    const { runtime, calls } = spyRuntime();
    const { reconciler: engine } = reconciler(view(), evidence(), { runtime });
    await engine.reconcile();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.merkleProof).toHaveLength(1);
    expect(calls[0]?.merkleLeafIndex).toBe(0n);
  });

  test("refuses to start a curve it cannot derive", async () => {
    const { reconciler: engine, runtime } = reconciler(
      view({ round: round({ state: "AwaitingFinalization" }) }),
      evidence(),
      { seed: null },
    );
    const outcome = await engine.reconcile();
    expect(outcome.steps).toEqual(["committed", "awaiting_seed"]);
    expect(runtime.current?.phase).toBe("betting");
  });

  test("starts the curve once betting closed on chain", async () => {
    const { reconciler: engine, runtime } = reconciler(
      view({ round: round({ state: "AwaitingFinalization" }) }),
    );
    const outcome = await engine.reconcile();
    expect(outcome.steps).toEqual([
      "committed",
      "started",
      "finalization_requested",
      "awaiting_finalization",
    ]);
    expect(runtime.current?.phase).toBe("awaiting_finalization");
  });

  test("never marks a round finalized without chain evidence", async () => {
    const { reconciler: engine, runtime } = reconciler(
      view({ round: round({ state: "Finalized" }) }),
      null,
    );
    const outcome = await engine.reconcile();
    expect(outcome.steps).toEqual([
      "committed",
      "started",
      "finalization_requested",
      "awaiting_evidence",
    ]);
    expect(["finalized", "settling", "settled"]).not.toContain(runtime.current?.phase);
  });

  test("only accepts finalized evidence for the round it started", async () => {
    const finalized = reconciler(view({ round: round({ state: "Finalized" }) }));
    expect((await finalized.reconciler.reconcile()).steps).toEqual([
      "committed",
      "started",
      "finalization_requested",
      "finalized",
      "settled",
    ]);
    expect(finalized.runtime.current?.phase).toBe("settled");

    const merelyConfirmed = reconciler(
      view({ round: round({ state: "Finalized" }) }),
      evidence({ status: "confirmed" }),
    );
    await expect(merelyConfirmed.reconciler.reconcile()).rejects.toThrow(/invalid finalization/);

    const wrongRound = reconciler(
      view({ round: round({ state: "Finalized" }) }),
      evidence({ roundId: 9n }),
    );
    await expect(wrongRound.reconciler.reconcile()).rejects.toThrow(/does not match/);
  });

  test("settles once every bet is terminal", async () => {
    const bet = {
      status: "Paid",
      roundId: 4n,
    } as unknown as DecodedUserBet;
    const { reconciler: engine, runtime } = reconciler(
      view({ round: round({ state: "Finalized", betCount: 1n, settledBets: 1n }), bets: [bet] }),
    );
    const outcome = await engine.reconcile();
    expect(outcome.steps).toEqual([
      "committed",
      "started",
      "finalization_requested",
      "finalized",
      "settled",
    ]);
    expect(runtime.current?.phase).toBe("settled");
  });

  test("holds a finalized round open while bets remain", async () => {
    const bet = { status: "Pending", roundId: 4n } as unknown as DecodedUserBet;
    const { reconciler: engine, runtime } = reconciler(
      view({ round: round({ state: "Finalized", betCount: 1n }), bets: [bet] }),
    );
    const outcome = await engine.reconcile();
    expect(outcome.steps).toEqual(["committed", "started", "finalization_requested", "finalized"]);
    expect(runtime.current?.phase).toBe("finalized");
  });

  test("is idempotent across repeated snapshots", async () => {
    const snapshot = view({ round: round({ state: "AwaitingFinalization" }) });
    const { reconciler: engine, runtime } = reconciler(snapshot);
    await engine.reconcile();
    const phase = runtime.current?.phase;
    const outcome = await engine.reconcile();
    expect(outcome.steps).toEqual(["awaiting_finalization"]);
    expect(runtime.current?.phase).toBe(phase);
  });

  test("ignores a chain view without an active round", async () => {
    const { reconciler: engine, runtime } = reconciler(
      view({
        house: { hasActiveRound: false, activeRoundId: 0n, nextRoundId: 5n } as never,
        round: null,
      }),
    );
    expect((await engine.reconcile()).steps).toEqual(["ignored"]);
    expect(runtime.current).toBeNull();
  });

  test("ignores a round the house is not pointing at", async () => {
    const { reconciler: engine, runtime } = reconciler(
      view({
        house: { hasActiveRound: true, activeRoundId: 9n, nextRoundId: 10n } as never,
      }),
    );
    expect((await engine.reconcile()).steps).toEqual(["ignored"]);
    expect(runtime.current).toBeNull();
  });
});
