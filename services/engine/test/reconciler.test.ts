import { describe, expect, test } from "bun:test";
import type { DecodedGameRound, DecodedUserBet } from "@crashooor/chain";
import { address } from "@solana/kit";
import type { ChainView } from "../src/observer";
import { ChainReconciler, type ReconcilerRuntime } from "../src/reconciler";
import { EngineRuntime } from "../src/runtime";
import { type FinalizationObservation, type ObservedBet, RoundController } from "../src/state";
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
  options: {
    runtime?: ReconcilerRuntime;
    seed?: Uint8Array | null;
    bets?: ObservedBet[];
    roundById?: DecodedGameRound | null;
  } = {},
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
      readBetsByRoundId: async () => options.bets ?? [],
      readRoundById: async () => options.roundById ?? null,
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

describe("a superseded round whose bets the engine never saw resolve", () => {
  const playerOne = address("C8cGhS5iox7HAGMQFjcw4zMeD8xY1w7Us3qKh9rGkief");
  const playerTwo = address("Bg5vVqx4gb17RFNpX71aEYXv4PaMSQywUJh6eGr92Xa3");
  const stakeOne = 1_000_000n;
  const stakeTwo = 23_000_000n;

  /**
   * Reproduces what a live round did. Two players bet in one round, the chain settled it
   * with one paid and one lost, and the engine had counted both bets but never polled in
   * the window where they became terminal, because the house had already moved on. The
   * round was dropped holding its whole payout reserve, with a settled count of zero, for a
   * round the chain had already paid out of.
   */
  function driveToFinalized(): {
    reconciler: ReturnType<typeof reconciler>["reconciler"];
    runtime: EngineRuntime;
  } {
    const runtime = new EngineRuntime({
      controller: new RoundController({ requireMerkleProof: false, now: () => NOW_MS }),
    });
    const { reconciler: engine } = reconciler(
      view({
        round: round({ state: "Finalized", betCount: 2n }),
        bets: [
          bet({ roundId: 4n, player: playerOne, stakeLamports: stakeOne }),
          bet({ roundId: 4n, player: playerTwo, stakeLamports: stakeTwo, autoCashoutBps: 30_000 }),
        ],
      }),
      evidence({ roundId: 4n }),
      { runtime, bets: [] },
    );
    return { reconciler: engine, runtime };
  }

  test("settles the dropped round from the chain", async () => {
    const { reconciler: engine, runtime } = driveToFinalized();
    await engine.reconcile();

    // Both bets are counted and both reserves are held, but neither has resolved.
    expect(runtime.current?.phase).toBe("finalized");
    expect(runtime.current?.betCount).toBe(2n);
    expect(runtime.current?.settledBets).toBe(0n);
    expect(runtime.current?.reservedPayoutLamports).toBe(71_000_000n);

    const { reconciler: settling } = reconciler(
      view({
        house: { hasActiveRound: true, activeRoundId: 5n, nextRoundId: 6n } as never,
        round: round({ roundId: 5n }),
      }),
      evidence({ roundId: 5n }),
      {
        runtime,
        bets: [
          bet({
            roundId: 4n,
            player: playerOne,
            stakeLamports: stakeOne,
            status: "Paid",
            maxPayoutLamports: 2_000_000n,
          }),
          bet({
            roundId: 4n,
            player: playerTwo,
            stakeLamports: stakeTwo,
            autoCashoutBps: 30_000,
            status: "Lost",
            maxPayoutLamports: 69_000_000n,
          }),
        ],
        roundById: round({ roundId: 4n, state: "Completed" }),
      },
    );

    const outcome = await settling.reconcile();
    expect(outcome.steps).toContain("settled");
    // The reserve is released and the next round is committed, rather than the engine
    // moving on still holding what the chain had already paid back.
    expect(runtime.current?.roundId).toBe(5n);
    expect(runtime.current?.reservedPayoutLamports).toBe(0n);
  });

  test("leaves a round alone when the chain cannot say how its bets ended", async () => {
    const { reconciler: engine, runtime } = driveToFinalized();
    await engine.reconcile();

    const { reconciler: superseded } = reconciler(
      view({
        house: { hasActiveRound: true, activeRoundId: 5n, nextRoundId: 6n } as never,
        round: round({ roundId: 5n }),
      }),
      evidence({ roundId: 5n }),
      { runtime, bets: [] },
    );

    // No readable bets means no basis to settle, and must not take the loop out either.
    const outcome = await superseded.reconcile();
    expect(outcome.steps).not.toContain("settled");
    expect(outcome.steps).not.toContain("failed");
  });
  test("settles a round that only got confirmed finalized as it was dropped", async () => {
    const runtime = new EngineRuntime({
      controller: new RoundController({ requireMerkleProof: false, now: () => NOW_MS }),
    });
    // No evidence, so the round stops at awaiting_finalization holding both reserves.
    const { reconciler: waiting } = reconciler(
      view({
        round: round({ state: "Finalized", betCount: 2n }),
        bets: [
          bet({ roundId: 4n, player: playerOne, stakeLamports: stakeOne }),
          bet({ roundId: 4n, player: playerTwo, stakeLamports: stakeTwo, autoCashoutBps: 30_000 }),
        ],
      }),
      null,
      { runtime, bets: [] },
    );
    await waiting.reconcile();
    expect(runtime.current?.phase).toBe("awaiting_finalization");
    expect(runtime.current?.reservedPayoutLamports).toBe(71_000_000n);

    // The chain has moved on, and now both evidence and the settled bets are readable.
    const { reconciler: engine } = reconciler(
      view({
        house: { hasActiveRound: true, activeRoundId: 5n, nextRoundId: 6n } as never,
        round: round({ roundId: 5n }),
      }),
      evidence({ roundId: 4n }),
      {
        runtime,
        bets: [
          bet({
            roundId: 4n,
            player: playerOne,
            stakeLamports: stakeOne,
            status: "Paid",
            maxPayoutLamports: 2_000_000n,
          }),
          bet({
            roundId: 4n,
            player: playerTwo,
            stakeLamports: stakeTwo,
            autoCashoutBps: 30_000,
            status: "Lost",
            maxPayoutLamports: 69_000_000n,
          }),
        ],
        roundById: round({ roundId: 4n, state: "Completed" }),
      },
    );

    const outcome = await engine.reconcile();
    expect(outcome.steps).toContain("settled");
    expect(runtime.current?.roundId).toBe(5n);
    expect(runtime.current?.reservedPayoutLamports).toBe(0n);
  });
});
