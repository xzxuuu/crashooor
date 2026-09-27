import { describe, expect, test } from "bun:test";
import {
  EventSequencer,
  emptyProtocolState,
  encodeWireEvent,
  SequenceReducer,
  validateClientMessage,
  validateServerEvent,
  type WireEnvelope,
} from "../src";

function event(
  sequencer: EventSequencer,
  type: "tick" | "round_running" | "round_ready_to_finalize" | "round_finalized",
  roundId = "1",
): WireEnvelope {
  if (type === "tick")
    return sequencer.next(type, roundId, {
      phase: "running",
      tick: "1",
      elapsed_ms: "50",
      multiplier_bps: "10500",
      curve_rate: "0.06",
      tick_period_ms: "50",
    });
  if (type === "round_running")
    return sequencer.next(type, roundId, {
      phase: "running",
      start_server_time_ms: 1000,
      curve_version: "curve-exp-0.06-v1",
    });
  if (type === "round_ready_to_finalize")
    return sequencer.next(type, roundId, {
      round_id: roundId,
      phase: "awaiting_finalization",
      start_server_time_ms: 1000,
      elapsed_ms: "1000",
      tick: "20",
      curve_rate: "0.06",
      tick_period_ms: "50",
      curve_version: "curve-exp-0.06-v1",
      finalization_required: true,
    });
  return sequencer.next(type, roundId, {
    phase: "finalized",
    crash_bps: "12000",
    crash_time_millis: "1000",
  });
}

describe("wire sequencing", () => {
  test("applies contiguous events and ignores duplicates", () => {
    const sequencer = new EventSequencer("stream", "1", "local", "program", () => 1_000);
    const reducer = new SequenceReducer();
    const snapshot = sequencer.next("snapshot", null, {
      round: { round_id: "1", phase: "betting", multiplier_bps: "10000" },
    });
    expect(reducer.apply(snapshot).accepted).toBe(true);
    const running = event(sequencer, "round_running");
    expect(reducer.apply(running).accepted).toBe(true);
    expect(reducer.apply(running).duplicate).toBe(true);
    expect(reducer.current.round?.phase).toBe("running");
  });

  test("represents awaiting reveal and rejects pre-finalization leaks", () => {
    const sequencer = new EventSequencer("stream", "1", "local", "program", () => 1_000);
    const reducer = new SequenceReducer();
    reducer.apply(
      sequencer.next("snapshot", null, {
        round: { round_id: "1", phase: "running", multiplier_bps: "10000" },
      }),
    );
    reducer.apply(event(sequencer, "round_running"));
    const ready = event(sequencer, "round_ready_to_finalize");
    expect(reducer.apply(ready).accepted).toBe(true);
    expect(reducer.current.round?.phase).toBe("awaiting_finalization");
    expect(reducer.current.round?.finalizationRequired).toBe(true);
    expect(reducer.current.round?.crashBps).toBeNull();
    expect(reducer.current.round?.crashTimeMillis).toBeNull();
    const finalized = sequencer.next("round_finalized", "1", {
      phase: "finalized",
      crash_bps: "12000",
      crash_time_millis: "1000",
    });
    expect(reducer.apply(finalized).accepted).toBe(true);
    expect(reducer.current.round?.phase).toBe("finalized");
    expect(reducer.current.finalizedRoundIds).toEqual(["1"]);
    expect(() =>
      validateServerEvent(
        sequencer.next("round_ready_to_finalize", "1", {
          phase: "awaiting_finalization",
          start_server_time_ms: 1_000,
          elapsed_ms: "1000",
          tick: "20",
          curve_rate: "0.06",
          tick_period_ms: "50",
          curve_version: "curve-exp-0.06-v1",
          finalization_required: true,
          crash_bps: "12000",
        }),
      ),
    ).toThrow("crash");
    expect(() =>
      validateServerEvent(
        sequencer.next("round_ready_to_finalize", "1", {
          phase: "awaiting_finalization",
          start_server_time_ms: 1_000,
          elapsed_ms: "1000",
          tick: "20",
          curve_rate: "0.06",
          tick_period_ms: "50",
          curve_version: "curve-exp-0.06-v1",
          finalization_required: true,
          seed_commitment: "a".repeat(64),
        }),
      ),
    ).toThrow("seed");
    expect(() =>
      validateServerEvent(
        sequencer.next("round_ready_to_finalize", "1", {
          round_id: "1",
          phase: "awaiting_finalization",
          start_server_time_ms: 1_000,
          elapsed_ms: "1000",
          tick: "20",
          multiplier_bps: "10500",
          curve_rate: "0.06",
          tick_period_ms: "50",
          curve_version: "curve-exp-0.06-v1",
          finalization_required: true,
        }),
      ),
    ).toThrow("ready event fields");
  });
  test("rejects crash fields on every pre-finalization round event", () => {
    const sequencer = new EventSequencer("stream", "1", "local", "program", () => 1_000);
    expect(() =>
      validateServerEvent(
        sequencer.next("snapshot", null, {
          round: {
            round_id: "1",
            phase: "running",
            multiplier_bps: "10000",
            crash_bps: "12000",
          },
        }),
      ),
    ).toThrow("crash");
    expect(() =>
      validateServerEvent(
        sequencer.next("round_committed", "1", {
          phase: "betting",
          seed_commitment: "a".repeat(64),
          merkle_root: "b".repeat(64),
          merkle_depth: 24,
          merkle_tree_size: "16777216",
          crash_time_millis: "1000",
        }),
      ),
    ).toThrow("crash");
    expect(() =>
      validateServerEvent(
        sequencer.next("round_running", "1", {
          phase: "running",
          start_server_time_ms: 1_000,
          curve_version: "curve-exp-0.06-v1",
          crash_bps: "12000",
        }),
      ),
    ).toThrow("crash");
    expect(() =>
      validateServerEvent(
        sequencer.next("tick", "1", {
          phase: "running",
          tick: "20",
          elapsed_ms: "1000",
          multiplier_bps: "10500",
          curve_rate: "0.06",
          tick_period_ms: "50",
          crash_bps: "12000",
        }),
      ),
    ).toThrow("crash");
    expect(() =>
      validateServerEvent(
        sequencer.next("round_ready_to_finalize", "1", {
          round_id: "1",
          phase: "awaiting_finalization",
          start_server_time_ms: 1_000,
          elapsed_ms: "1000",
          tick: "20",
          curve_rate: "0.06",
          tick_period_ms: "50",
          curve_version: "curve-exp-0.06-v1",
          finalization_required: true,
          crash_time_millis: "1000",
        }),
      ),
    ).toThrow("crash");
  });

  test("requests a resync for a sequence gap", () => {
    const sequencer = new EventSequencer("stream", "1", "local", "program", () => 1_000);
    const reducer = new SequenceReducer();
    reducer.apply(sequencer.next("snapshot", null, { round: { round_id: "1", phase: "betting" } }));
    reducer.apply(event(sequencer, "round_running"));
    const first = sequencer.next("tick", "1", {
      phase: "running",
      tick: "1",
      elapsed_ms: "50",
      multiplier_bps: "10500",
      curve_rate: "0.06",
      tick_period_ms: "50",
    });
    reducer.apply(first);
    sequencer.next("heartbeat", "1", {});
    sequencer.next("heartbeat", "1", {});
    const gap = event(sequencer, "tick");
    const result = reducer.apply(gap);
    expect(result.accepted).toBe(false);
    expect(result.needsResync).toBe(true);
    expect(result.gapFrom).toBe(BigInt(first.seq) + 1n);
  });

  test("does not carry a prior crash point into a running snapshot", () => {
    const sequencer = new EventSequencer("stream", "1", "local", "program", () => 1_000);
    const reducer = new SequenceReducer();
    reducer.apply(
      sequencer.next("snapshot", null, {
        round: { round_id: "1", phase: "betting", multiplier_bps: "10000" },
      }),
    );
    const invalidFinalization = reducer.apply(
      sequencer.next("round_finalized", "1", {
        phase: "finalized",
        crash_bps: "12000",
        crash_time_millis: "1000",
      }),
    );
    expect(invalidFinalization.needsResync).toBe(true);
    reducer.apply(
      sequencer.next("round_running", "1", {
        phase: "running",
        start_server_time_ms: 2_000,
        curve_version: "curve-exp-0.06-v1",
      }),
    );
    expect(reducer.current.round?.crashBps).toBeNull();
    expect(reducer.current.round?.crashTimeMillis).toBeNull();
  });

  test("encodes bigint payload fields as decimal strings", () => {
    const sequencer = new EventSequencer("stream", "1", "local", "program", () => 1_000);
    const encoded = encodeWireEvent(
      sequencer.next("snapshot", null, { bankroll: { available: 123n } }),
    );
    expect(JSON.parse(encoded).data.bankroll.available).toBe("123");
  });

  test("rejects malformed snapshots, ticks, and pre-final crash fields", () => {
    const sequencer = new EventSequencer("stream", "1", "local", "program", () => 1_000);
    expect(() =>
      validateServerEvent(
        sequencer.next("snapshot", null, { round: { round_id: "1", phase: "unknown" } }),
      ),
    ).toThrow("phase");
    expect(() =>
      validateServerEvent(
        sequencer.next("tick", "1", {
          phase: "running",
          tick: 1,
          elapsed_ms: "50",
          multiplier_bps: "10000",
          curve_rate: "0.06",
          tick_period_ms: "50",
        }),
      ),
    ).toThrow("decimal");
    expect(() =>
      validateServerEvent(
        sequencer.next("round_running", "1", {
          phase: "running",
          start_server_time_ms: 1,
          curve_version: "curve-exp-0.06-v1",
          crash_bps: "12000",
        }),
      ),
    ).toThrow("before finalization");
    expect(() =>
      validateServerEvent(
        sequencer.next("bankroll", null, {
          vault: "1",
          mint: "1",
          available: "1",
          locked: "0",
          reserved: "0",
          total: "1",
          slot: null,
        }),
      ),
    ).not.toThrow();
  });

  test("rejects malformed bankroll values and hidden outcome fields", () => {
    const sequencer = new EventSequencer("stream", "1", "local", "program", () => 1_000);
    expect(() =>
      validateServerEvent(
        sequencer.next("bankroll", null, {
          vault: "x",
          mint: null,
          available: "0",
          locked: "0",
          reserved: "0",
          total: "0",
          slot: null,
        }),
      ),
    ).toThrow("vault");
    expect(() =>
      validateServerEvent(
        sequencer.next("round_committed", "1", {
          phase: "betting",
          seed_commitment: "a".repeat(64),
          merkle_root: "b".repeat(64),
          merkle_depth: 0,
          merkle_tree_size: "1",
          seed: "c".repeat(64),
        }),
      ),
    ).toThrow("crash point");
  });

  test("rejects impossible round transitions and leader epoch changes", () => {
    const first = new EventSequencer("stream", "leader-1", "local", "program", () => 1);
    const reducer = new SequenceReducer();
    reducer.apply(first.next("snapshot", null, { round: null }));
    const committed = first.next("round_committed", "1", {
      phase: "betting",
      seed_commitment: "a".repeat(64),
      merkle_root: "b".repeat(64),
      merkle_depth: 0,
      merkle_tree_size: "1",
    });
    expect(reducer.apply(committed).accepted).toBe(true);
    const next = new EventSequencer("stream", "leader-2", "local", "program", () => 1_001);
    const changedLeader = next.next("round_running", "1", {
      phase: "running",
      start_server_time_ms: 1_000,
      curve_version: "curve-exp-0.06-v1",
    });
    expect(reducer.apply(changedLeader).needsResync).toBe(true);
  });

  test("validates client resume and ping messages", () => {
    expect(
      validateClientMessage({
        protocol: "crash_bankroll.realtime",
        v: 1,
        type: "ping",
        nonce: "n",
        client_time_ms: 1,
      }),
    ).toBeTruthy();
    expect(() =>
      validateClientMessage({
        protocol: "crash_bankroll.realtime",
        v: 1,
        type: "resume",
        stream_id: "s",
        last_seq: "-1",
        last_round_id: null,
        last_tick: 0,
      }),
    ).toThrow();
    expect(emptyProtocolState().lastSeq).toBe(-1n);
  });
});

describe("control events are not round scoped", () => {
  test("accepts a heartbeat regardless of the round phase", () => {
    const sequencer = new EventSequencer("stream", "leader", "devnet", "program", () => 1_000);
    const reducer = new SequenceReducer();
    reducer.apply(
      sequencer.next("snapshot", null, {
        round: { round_id: "4", phase: "running", multiplier_bps: "11000" },
      }),
    );
    const beat = sequencer.next("heartbeat", null, {
      nonce: "n",
      client_time_ms: 1,
      server_time_ms: 2,
    });
    const result = reducer.apply(beat);
    expect(result.accepted).toBe(true);
    expect(result.needsResync).toBe(false);
  });

  test("accepts bankroll and error events with a null round", () => {
    const sequencer = new EventSequencer("stream", "leader", "devnet", "program", () => 1_000);
    const reducer = new SequenceReducer();
    reducer.apply(
      sequencer.next("snapshot", null, {
        round: { round_id: "4", phase: "betting", multiplier_bps: "10000" },
      }),
    );
    const bankroll = reducer.apply(
      sequencer.next("bankroll", null, {
        vault: "100",
        mint: "100",
        available: "100",
        locked: "0",
        reserved: "0",
        total: "100",
        slot: "1",
      }),
    );
    expect(bankroll.accepted).toBe(true);
    const failure = reducer.apply(
      sequencer.next("error", null, {
        code: "ENGINE_ERROR",
        message: "boom",
        retryable: false,
      }),
    );
    expect(failure.accepted).toBe(true);
    expect(failure.needsResync).toBe(false);
  });

  test("still refuses a round event that arrives out of phase", () => {
    const sequencer = new EventSequencer("stream", "leader", "devnet", "program", () => 1_000);
    const reducer = new SequenceReducer();
    reducer.apply(
      sequencer.next("snapshot", null, {
        round: { round_id: "4", phase: "betting", multiplier_bps: "10000" },
      }),
    );
    const outOfPhase = reducer.apply(
      sequencer.next("round_finalized", "4", {
        phase: "finalized",
        crash_bps: "12000",
        crash_time_millis: "10",
      }),
    );
    expect(outOfPhase.accepted).toBe(false);
    expect(outOfPhase.needsResync).toBe(true);
  });
});
