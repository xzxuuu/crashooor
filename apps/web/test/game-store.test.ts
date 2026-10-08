import { beforeEach, describe, expect, test } from "bun:test";
import {
  BPS_DENOMINATOR,
  EventSequencer,
  SequenceReducer,
  type WireEnvelope,
} from "@crashooor/protocol";
import { useGameStore } from "../src/state/game-store";

let emitter = new EventSequencer("stream", "leader", "devnet", "program", () => 1_000_000);
let reducer = new SequenceReducer();

function resetStream(): void {
  emitter = new EventSequencer("stream", "leader", "devnet", "program", () => 1_000_000);
  reducer = new SequenceReducer();
}

function apply(event: WireEnvelope): void {
  const result = reducer.apply(event);
  expect(result.accepted).toBe(true);
  useGameStore.getState().applyProtocolState(result.state, event);
}

function points(): { elapsedMs: number; multiplier: number; source: string }[] {
  return useGameStore.getState().points;
}

function runningSnapshot(roundId: string, elapsedMs: number): WireEnvelope {
  return emitter.next("snapshot", null, {
    round: {
      round_id: roundId,
      phase: "running",
      multiplier_bps: String(Math.round(10_000 * 1.5)),
      elapsed_ms: String(elapsedMs),
      start_server_time_ms: 1_000_000 - elapsedMs,
      max_payout_cap: "1000000000",
    },
  });
}

describe("game store chart points", () => {
  beforeEach(() => {
    resetStream();
    useGameStore.setState({
      points: [{ elapsedMs: 0, multiplier: 1, source: "curve" }],
      history: [],
    });
  });

  test("appends server ticks and ignores impossible multipliers", () => {
    apply(runningSnapshot("1", 0));
    apply(
      emitter.next("tick", "1", {
        phase: "running",
        tick: "20",
        elapsed_ms: "1000",
        multiplier_bps: "18000",
        curve_rate: "0.06",
        tick_period_ms: "50",
      }),
    );
    expect(points().at(-1)).toEqual({ elapsedMs: 1_000, multiplier: 1.8, source: "server" });

    apply(
      emitter.next("tick", "1", {
        phase: "running",
        tick: "21",
        elapsed_ms: "1050",
        multiplier_bps: "0",
        curve_rate: "0.06",
        tick_period_ms: "50",
      }),
    );
    expect(points().at(-1)).toEqual({ elapsedMs: 1_000, multiplier: 1.8, source: "server" });
  });

  test("never moves the chart backwards and replaces a repeated tick", () => {
    apply(runningSnapshot("1", 0));
    const tick = (tickId: string, elapsed: string, bps: string): WireEnvelope =>
      emitter.next("tick", "1", {
        phase: "running",
        tick: tickId,
        elapsed_ms: elapsed,
        multiplier_bps: bps,
        curve_rate: "0.06",
        tick_period_ms: "50",
      });
    apply(tick("20", "2000", "20000"));
    apply(tick("21", "1000", "30000"));
    expect(points().at(-1)?.elapsedMs).toBe(2_000);
    apply(tick("22", "2000", "25000"));
    expect(points().at(-1)).toEqual({ elapsedMs: 2_000, multiplier: 2.5, source: "server" });
    expect(points().filter((point) => point.elapsedMs === 2_000)).toHaveLength(1);
  });

  test("caps the number of chart points", () => {
    apply(runningSnapshot("1", 0));
    for (let index = 1; index <= 2_600; index += 1) {
      apply(
        emitter.next("tick", "1", {
          phase: "running",
          tick: String(index),
          elapsed_ms: String(index * 50),
          multiplier_bps: "11000",
          curve_rate: "0.06",
          tick_period_ms: "50",
        }),
      );
    }
    expect(points().length).toBeLessThanOrEqual(2_400);
    expect(points().at(-1)?.elapsedMs).toBe(2_600 * 50);
  });

  test("resets the curve when a snapshot belongs to a new round", () => {
    apply(runningSnapshot("1", 0));
    apply(
      emitter.next("tick", "1", {
        phase: "running",
        tick: "20",
        elapsed_ms: "2000",
        multiplier_bps: "30000",
        curve_rate: "0.06",
        tick_period_ms: "50",
      }),
    );
    expect(points().length).toBeGreaterThan(1);
    apply(runningSnapshot("2", 0));
    expect(points()).toEqual([{ elapsedMs: 0, multiplier: 1, source: "curve" }]);
  });

  test("reads a server supplied curve in basis points without mangling it", () => {
    apply(
      emitter.next("snapshot", null, {
        round: { round_id: "1", phase: "running", multiplier_bps: "10000" },
        curve: [
          { elapsed_ms: 0, multiplier_bps: "10000" },
          { elapsed_ms: 500, multiplier_bps: "120000" },
          { elapsed_ms: 1_000, multiplier_bps: "900000" },
          { elapsed_ms: 1_500, multiplier_bps: "0" },
        ],
      }),
    );
    expect(points().map((point) => point.multiplier)).toEqual([1, 12, 90]);
  });

  test("accepts a plain multiplier alongside basis points", () => {
    apply(
      emitter.next("snapshot", null, {
        round: { round_id: "1", phase: "running", multiplier_bps: "10000" },
        curve: [
          { elapsedMs: 0, multiplier: 1 },
          { elapsedMs: 250, multiplier: 14.5 },
        ],
      }),
    );
    expect(points().map((point) => point.multiplier)).toEqual([1, 14.5]);
  });
});

describe("game store history and capacity", () => {
  beforeEach(() => {
    resetStream();
    useGameStore.setState({
      points: [{ elapsedMs: 0, multiplier: 1, source: "curve" }],
      history: [],
    });
  });

  function finalizedRound(roundId: string): void {
    apply(runningSnapshot(roundId, 0));
    apply(
      emitter.next("tick", roundId, {
        phase: "running",
        tick: "20",
        elapsed_ms: "2000",
        multiplier_bps: "15000",
        curve_rate: "0.06",
        tick_period_ms: "50",
      }),
    );
    apply(
      emitter.next("round_ready_to_finalize", roundId, {
        phase: "awaiting_finalization",
        start_server_time_ms: 1_000_000,
        elapsed_ms: "2000",
        tick: "40",
        curve_rate: "0.06",
        tick_period_ms: "50",
        curve_version: "curve-exp-0.06-v1",
        finalization_required: true,
      }),
    );
    apply(
      emitter.next("round_finalized", roundId, {
        phase: "finalized",
        crash_bps: "15000",
        crash_time_millis: "2000",
      }),
    );
  }

  test("appends the crash point and a history entry on finalize", () => {
    finalizedRound("7");
    const state = useGameStore.getState();
    expect(state.protocolState.round?.crashBps).toBe(15_000n);
    expect(points().at(-1)).toEqual({ elapsedMs: 2_000, multiplier: 1.5, source: "crash" });
    expect(state.history[0]).toMatchObject({
      roundId: "7",
      status: "finalized",
      multiplier: "1.5x",
    });
  });

  test("never shows a crash point the chain has not finalized", () => {
    // The product's central claim is that a crash point appears only when the program
    // reveals it. The wire layer already refuses a crash on anything but a finalized
    // event, but the store is what the UI reads, so this pins the invariant where a reader
    // would look for it: through betting and running there is no crash point to show, at
    // any point on the curve, and only finalization produces one.
    const roundId = "7";
    apply(runningSnapshot(roundId, 0));
    const running = useGameStore.getState();
    expect(running.protocolState.round?.crashBps ?? null).toBeNull();
    expect(running.protocolState.round?.crashTimeMillis ?? null).toBeNull();
    expect(points().some((point) => point.source === "crash")).toBe(false);

    apply(
      emitter.next("tick", roundId, {
        phase: "running",
        tick: "20",
        elapsed_ms: "2000",
        multiplier_bps: "15000",
        curve_rate: "0.06",
        tick_period_ms: "50",
      }),
    );
    // The curve has climbed and still there is nothing claiming a crash, which is the
    // distinction the banner on every page is making.
    expect(useGameStore.getState().protocolState.round?.crashBps ?? null).toBeNull();
    expect(points().some((point) => point.source === "crash")).toBe(false);

    // Finalization goes through awaiting_finalization first, and the crash arrives only
    // with it.
    apply(
      emitter.next("round_ready_to_finalize", roundId, {
        phase: "awaiting_finalization",
        start_server_time_ms: 1_000_000,
        elapsed_ms: "2000",
        tick: "40",
        curve_rate: "0.06",
        tick_period_ms: "50",
        curve_version: "curve-exp-0.06-v1",
        finalization_required: true,
      }),
    );
    expect(useGameStore.getState().protocolState.round?.crashBps ?? null).toBeNull();

    apply(
      emitter.next("round_finalized", roundId, {
        phase: "finalized",
        crash_bps: "15000",
        crash_time_millis: "2000",
      }),
    );
    expect(useGameStore.getState().protocolState.round?.crashBps).toBe(15_000n);
    expect(points().at(-1)).toEqual({ elapsedMs: 2_000, multiplier: 1.5, source: "crash" });
  });

  test("bounds the history and replaces a repeated round", () => {
    for (let index = 1; index <= 25; index += 1) finalizedRound(String(index));
    const history = useGameStore.getState().history;
    expect(history.length).toBe(20);
    expect(history[0].roundId).toBe("25");
    finalizedRound("25");
    const repeated = useGameStore.getState().history;
    expect(repeated.filter((entry) => entry.roundId === "25")).toHaveLength(1);
    expect(repeated.length).toBe(20);
  });

  test("marks a history entry settled when the round settles", () => {
    finalizedRound("9");
    apply(
      emitter.next("round_settled", "9", {
        phase: "settled",
        settled_bets: "1",
        paid_lamports: "1000000",
      }),
    );
    expect(useGameStore.getState().history[0].status).toBe("settled");
  });

  test("carries the payout cap across ticks and resets it for a new round", () => {
    apply(
      emitter.next("snapshot", null, {
        round: {
          round_id: "3",
          phase: "running",
          multiplier_bps: "10000",
          elapsed_ms: "0",
          start_server_time_ms: 1_000_000,
          max_payout_cap: "1000000000",
          reserved_payout: "250000000",
        },
      }),
    );
    const first = useGameStore.getState().roundCapacity;
    expect(first.totalCapLamports).toBe(1_000_000_000n);
    expect(first.reservedPayoutLamports).toBe(250_000_000n);

    apply(
      emitter.next("tick", "3", {
        phase: "running",
        tick: "1",
        elapsed_ms: "50",
        multiplier_bps: "10100",
        curve_rate: "0.06",
        tick_period_ms: "50",
      }),
    );
    const carried = useGameStore.getState().roundCapacity;
    expect(carried.roundId).toBe("3");
    expect(carried.totalCapLamports).toBe(1_000_000_000n);

    apply(runningSnapshot("4", 0));
    const reset = useGameStore.getState().roundCapacity;
    expect(reset.roundId).toBe("4");
    expect(reset.reservedPayoutLamports).toBeNull();
  });

  test("keeps a running multiplier consistent with basis points", () => {
    apply(
      emitter.next("snapshot", null, {
        round: { round_id: "5", phase: "running", multiplier_bps: String(1_234_567) },
      }),
    );
    const round = useGameStore.getState().protocolState.round;
    expect(round?.multiplierBps).toBe(1_234_567n);
    expect(Number(round?.multiplierBps) / Number(BPS_DENOMINATOR)).toBeCloseTo(123.4567, 4);
  });
});
