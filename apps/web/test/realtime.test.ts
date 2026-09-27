import { describe, expect, test } from "bun:test";
import { EventSequencer, PROGRAM_ID, SequenceReducer } from "@crashooor/protocol";
import { RealtimeClient } from "../src/lib/realtime/realtime-client";
import { isStale, reconnectDelay } from "../src/lib/realtime/reconnect";
import { useGameStore } from "../src/state/game-store";

type Listener = (event: Event) => void;

class FakeSocket {
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const callback: Listener =
      typeof listener === "function" ? listener : (event) => listener.handleEvent(event);
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(callback);
    this.listeners.set(type, listeners);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", { type: "open", currentTarget: this } as unknown as Event);
  }

  message(data: unknown): void {
    this.emit("message", {
      type: "message",
      data: JSON.stringify(data),
      currentTarget: this,
    } as unknown as Event);
  }

  emitClose(): void {
    this.readyState = 3;
    this.emit("close", { type: "close", currentTarget: this } as unknown as Event);
  }

  private emit(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

describe("web client sequencing helpers", () => {
  test("keeps the reveal boundary while applying contiguous events", () => {
    const sequencer = new EventSequencer("stream", "leader", "devnet", "program", () => 1_000);
    const reducer = new SequenceReducer();
    reducer.apply(
      sequencer.next("snapshot", null, {
        round: { round_id: "9", phase: "running", multiplier_bps: "10000" },
      }),
    );
    reducer.apply(
      sequencer.next("round_running", "9", {
        phase: "running",
        start_server_time_ms: 1_000,
        curve_version: "curve-exp-0.06-v1",
      }),
    );
    const ready = sequencer.next("round_ready_to_finalize", "9", {
      round_id: "9",
      phase: "awaiting_finalization",
      start_server_time_ms: 1_000,
      elapsed_ms: "1000",
      tick: "20",
      curve_rate: "0.06",
      tick_period_ms: "50",
      curve_version: "curve-exp-0.06-v1",
      finalization_required: true,
    });
    expect(reducer.apply(ready).accepted).toBe(true);
    expect(reducer.current.round?.phase).toBe("awaiting_finalization");
    expect(reducer.current.round?.crashBps).toBeNull();
    const finalized = sequencer.next("round_finalized", "9", {
      phase: "finalized",
      crash_bps: "12000",
      crash_time_millis: "1000",
    });
    expect(reducer.apply(finalized).accepted).toBe(true);
    expect(reducer.current.round?.crashBps).toBe(12_000n);
  });

  test("uses bounded jittered reconnect delays", () => {
    expect(reconnectDelay(0, () => 0)).toBe(500);
    expect(reconnectDelay(3, () => 0.5)).toBe(4_150);
    expect(reconnectDelay(20, () => 0)).toBe(30_000);
  });

  test("marks a stream stale before heartbeat timeout", () => {
    expect(isStale(1_000, 1_200)).toBe(false);
    expect(isStale(1_000, 3_501)).toBe(true);
    expect(isStale(0, 10_000)).toBe(false);
  });

  test("requires hello before accepting a snapshot and resumes after reconnect", () => {
    useGameStore.setState({
      status: "idle",
      protocolState: {
        streamId: null,
        leaderEpoch: null,
        lastSeq: -1n,
        round: null,
        bankroll: null,
        lastBet: null,
        lastCashout: null,
        finalizedRoundIds: [],
      },
      points: [{ elapsedMs: 0, multiplier: 1, source: "curve" }],
      roundCapacity: {
        roundId: null,
        totalCapLamports: null,
        reservedPayoutLamports: null,
        remainingCapacityLamports: null,
      },
    });
    const sockets: FakeSocket[] = [];
    const client = new RealtimeClient({
      url: "ws://test",
      heartbeatPeriodMs: 1_000,
      expectedCluster: "local",
      webSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    client.start();
    const first = sockets[0];
    first.open();
    expect(JSON.parse(first.sent[0]).type).toBe("hello");
    const firstSequencer = new EventSequencer(
      "stream-1",
      "leader",
      "local",
      PROGRAM_ID,
      () => 1_000,
    );
    first.message({ type: "hello" });
    first.message(
      firstSequencer.next("snapshot", null, {
        round: { round_id: "9", phase: "running", multiplier_bps: "10000" },
      }),
    );
    expect(useGameStore.getState().protocolState.round?.roundId).toBe("9");
    expect(useGameStore.getState().protocolState.lastSeq).toBe(1n);
    first.message({ type: "hello" });
    const firstResume = JSON.parse(first.sent[1]);
    expect(firstResume.type).toBe("resume");
    expect(firstResume.stream_id).toBe("stream-1");
    expect(firstResume.last_seq).toBe("1");

    client.reconnectNow();
    const second = sockets[1];
    second.open();
    first.emitClose();
    const secondSequencer = new EventSequencer(
      "stream-2",
      "leader",
      "local",
      PROGRAM_ID,
      () => 2_000,
    );
    second.message({ type: "hello" });
    second.message(
      secondSequencer.next("snapshot", null, {
        round: { round_id: "10", phase: "running", multiplier_bps: "10000" },
      }),
    );
    expect(useGameStore.getState().protocolState.round?.roundId).toBe("10");
    second.message({ type: "hello" });
    const secondResume = JSON.parse(second.sent[1]);
    expect(secondResume.type).toBe("resume");
    expect(secondResume.stream_id).toBe("stream-1");
    expect(secondResume.last_seq).toBe("1");
    client.stop();
  });
});
