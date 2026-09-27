import { describe, expect, test } from "bun:test";
import type { DecodedUserBet } from "@crashooor/chain";
import type { ChainView } from "../src/observer";
import { ChainReconciler, type ReconcilerRuntime } from "../src/reconciler";
import { EngineRuntime } from "../src/runtime";
import type { FinalizationObservation } from "../src/state";
import {
  finalizationEvidence as evidence,
  NOW_MS,
  PREIMAGE,
  round,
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
