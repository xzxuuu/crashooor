import { describe, expect, test } from "bun:test";
import { decodeWireEvent, EventSequencer } from "@crashooor/protocol";
import { BoundedEventQueue, type ClientTransport, StreamBroadcaster } from "../src";

function transport(): ClientTransport & { sent: string[]; closed: boolean } {
  const sent: string[] = [];
  return {
    sent,
    closed: false,
    send(payload) {
      sent.push(payload);
    },
    close() {
      this.closed = true;
    },
  };
}

describe("bounded broadcaster", () => {
  test("preserves sequenced events instead of coalescing them", () => {
    const queue = new BoundedEventQueue(2, 1_000);
    const sequencer = new EventSequencer("s", "1", "local", "p", () => 1);
    const first = sequencer.next("tick", "1", { tick: 1 });
    const second = sequencer.next("tick", "1", { tick: 2 });
    const third = sequencer.next("tick", "1", { tick: 3 });
    expect(queue.enqueue(first, 10)).toBe("accepted");
    expect(queue.enqueue(second, 10)).toBe("accepted");
    expect(queue.enqueue(third, 10)).toBe("overflow");
    expect(queue.drain().map((entry) => entry.event.seq)).toEqual(["1", "2"]);
    expect(queue.drain()).toHaveLength(0);
  });

  test("keeps private events off public client transports", async () => {
    const sequencer = new EventSequencer("s", "1", "local", "p", () => 1);
    const delivered: string[] = [];
    const broadcaster = new StreamBroadcaster(
      sequencer,
      () => ({}),
      10,
      1_000,
      1_000,
      (event) => delivered.push(event.type),
    );
    const client = transport();
    broadcaster.addClient("client", client);
    broadcaster.publish(sequencer.next("round_ready_to_finalize", "1", {}, "relayer", "private"));
    await broadcaster.flush("client");
    expect(client.sent).toHaveLength(0);
    expect(delivered).toEqual(["round_ready_to_finalize"]);
  });

  test("preserves event order while flushing a client", async () => {
    const sequencer = new EventSequencer("s", "1", "local", "p", () => 1);
    const broadcaster = new StreamBroadcaster(sequencer, () => ({}));
    const client = transport();
    broadcaster.addClient("client", client);
    broadcaster.next("tick", "1", {
      phase: "running",
      tick: "1",
      elapsed_ms: "50",
      multiplier_bps: "10500",
      curve_rate: "0.06",
      tick_period_ms: "50",
    });
    broadcaster.next("heartbeat", "1", {});
    broadcaster.next("round_finalized", "1", {
      phase: "finalized",
      crash_bps: "12000",
      crash_time_millis: "1000",
    });
    await broadcaster.flush("client");
    expect(client.sent.map((payload) => decodeWireEvent(payload).type)).toEqual([
      "tick",
      "heartbeat",
      "round_finalized",
    ]);
    expect(client.sent.map((payload) => decodeWireEvent(payload).seq)).toEqual(["1", "2", "3"]);
  });

  test("flushes published events without an explicit flush call", async () => {
    const sequencer = new EventSequencer("s", "1", "local", "p", () => 1);
    const broadcaster = new StreamBroadcaster(sequencer, () => ({}));
    const client = transport();
    broadcaster.addClient("client", client);
    broadcaster.next("round_running", "1", {
      phase: "running",
      start_server_time_ms: 1,
      curve_version: "curve-exp-0.06-v1",
    });
    await Bun.sleep(0);
    expect(client.sent).toHaveLength(1);
    expect(decodeWireEvent(client.sent[0]).type).toBe("round_running");
  });

  test("closes a client whose transport buffer is above the limit", () => {
    const sequencer = new EventSequencer("s", "1", "local", "p", () => 1);
    const broadcaster = new StreamBroadcaster(sequencer, () => ({}), 10, 1_000, 100);
    const client = { ...transport(), bufferedAmount: 101 };
    broadcaster.addClient("client", client);
    broadcaster.next("heartbeat", null, {});
    expect(client.closed).toBe(true);
  });

  test("overflows rather than reordering control events", () => {
    const queue = new BoundedEventQueue(2, 1_000);
    const sequencer = new EventSequencer("s", "1", "local", "p", () => 1);
    queue.enqueue(sequencer.next("tick", "1", { tick: 1 }), 10);
    queue.enqueue(sequencer.next("heartbeat", "1", {}), 10);
    expect(queue.enqueue(sequencer.next("round_finalized", "1", { phase: "finalized" }), 10)).toBe(
      "overflow",
    );
    expect(queue.drain().map((entry) => entry.event.type)).toEqual(["tick", "heartbeat"]);
  });

  test("disconnects a client when the queue overflows", async () => {
    const sequencer = new EventSequencer("s", "1", "local", "p", () => 1);
    const broadcaster = new StreamBroadcaster(sequencer, () => ({}), 1, 1_000);
    const client = transport();
    broadcaster.addClient("client", client);
    broadcaster.next("round_committed", "1", {});
    broadcaster.next("round_running", "1", {});
    expect(client.closed).toBe(true);
  });

  test("sends a valid snapshot without a fabricated resume sequence", async () => {
    const sequencer = new EventSequencer("s", "1", "local", "p", () => 1);
    const broadcaster = new StreamBroadcaster(sequencer, () => ({
      round: { round_id: "1", phase: "betting", multiplier_bps: "10000" },
    }));
    const client = transport();
    broadcaster.addClient("client", client);
    await broadcaster.snapshot("client");
    await broadcaster.flush("client");
    const snapshot = decodeWireEvent(client.sent[0]);
    expect(snapshot.type).toBe("snapshot");
    expect(snapshot.seq).toBe("1");
    expect(snapshot.data.resumed_from_seq).toBeUndefined();
  });

  test("honors a valid resume sequence", async () => {
    const sequencer = new EventSequencer("s", "1", "local", "p", () => 1);
    const broadcaster = new StreamBroadcaster(sequencer, () => ({}));
    const client = transport();
    broadcaster.addClient("client", client);
    await broadcaster.resume("client", "7");
    await broadcaster.flush("client");
    const snapshot = decodeWireEvent(client.sent[0]);
    expect(snapshot.type).toBe("snapshot");
    expect(snapshot.data.resumed_from_seq).toBe("7");
  });
});
