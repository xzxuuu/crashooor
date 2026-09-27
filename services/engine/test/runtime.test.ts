import { describe, expect, test } from "bun:test";
import { decodeWireEvent, seedCommitment } from "@crashooor/protocol";
import type { SchedulerClock } from "../src";
import { EngineRuntime, InMemoryEventBus, RoundController } from "../src";

class ManualClock implements SchedulerClock {
  nowValue = 0;
  private readonly waiters: Array<{
    deadline: number;
    resolve: () => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
  }> = [];

  now(): number {
    return this.nowValue;
  }

  sleepUntil(deadline: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter = { deadline, resolve, reject, signal };
      this.waiters.push(waiter);
      signal?.addEventListener(
        "abort",
        () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error("clock stopped"));
        },
        { once: true },
      );
    });
  }

  advance(milliseconds: number): void {
    this.nowValue += milliseconds;
    for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.waiters[index];
      if (waiter.deadline <= this.nowValue) {
        this.waiters.splice(index, 1);
        waiter.resolve();
      }
    }
  }
}

describe("engine runtime", () => {
  test("emits a ready signal and reveals only after chain confirmation", async () => {
    const clock = new ManualClock();
    let wallNow = 1_000_000_000_000;
    const bus = new InMemoryEventBus();
    const events: string[] = [];
    await bus.subscribe("crashooor:engine:events", (payload) => {
      events.push(payload);
    });
    const advance = (milliseconds: number) => {
      clock.advance(milliseconds);
      wallNow += milliseconds;
    };
    const seed = new Uint8Array(32).fill(7);
    const controller = new RoundController({
      requireMerkleProof: false,
      now: () => wallNow,
      outcome: () => ({
        outcomeU: 1n,
        crashBps: 12_000n,
        instantCrash: false,
        crashTimeMillis: 100n,
      }),
    });
    const runtime = new EngineRuntime({
      controller,
      bus,
      now: () => wallNow,
      schedulerClock: clock,
      heartbeatPeriodMs: 100_000,
    });
    runtime.start();
    runtime.commitRound({
      roundId: 1n,
      seedCommitment: seedCommitment(seed),
      merkleRoot: new Uint8Array(32).fill(8),
      merkleDepth: 24,
      merkleTreeSize: 16_777_216n,
      payoutCapLamports: 100n,
    });
    runtime.startRound(seed, wallNow);
    await Bun.sleep(0);
    advance(50);
    await Bun.sleep(0);
    await runtime.flush();
    advance(50);
    await Bun.sleep(0);
    await runtime.flush();
    const decoded = events.map((payload) => decodeWireEvent(payload));
    const ticks = decoded.filter((event) => event.type === "tick");
    expect(ticks).toHaveLength(1);
    expect(ticks[0].data.tick).toBe("1");
    expect(ticks[0].data.elapsed_ms).toBe("50");
    expect(ticks[0].data.multiplier_bps).toBeTypeOf("string");
    expect(ticks[0].data.curve_rate).toBe("0.06");
    expect(decoded.every((event) => event.data.crash_bps === undefined)).toBe(true);
    expect(decoded.every((event) => event.data.crash_time_millis === undefined)).toBe(true);
    const ready = decoded.filter((event) => event.type === "round_ready_to_finalize");
    expect(ready).toHaveLength(1);
    expect(ready[0].data.finalization_required).toBe(true);
    expect(ready[0].data.phase).toBe("awaiting_finalization");
    expect(ready[0].data.crash_bps).toBeUndefined();
    expect(ready[0].data.crash_time_millis).toBeUndefined();
    expect(ready[0].data.multiplier_bps).toBeUndefined();
    expect(ready[0].data.seed_commitment).toBeUndefined();
    expect(ready[0].data.seed).toBeUndefined();
    expect(runtime.finalizationRequested).toBe(true);
    expect(runtime.controller.current?.phase).toBe("awaiting_finalization");
    const countBeforeWait = events.length;
    advance(50);
    await Bun.sleep(0);
    await runtime.flush();
    expect(events).toHaveLength(countBeforeWait);
    expect(
      events.filter((payload) => decodeWireEvent(payload).type === "round_ready_to_finalize"),
    ).toHaveLength(1);
    runtime.confirmFinalizedFromChain({
      roundId: 1n,
      instruction: "finalize_round",
      status: "finalized",
      signature: "chain-signature",
      observedAtMs: wallNow,
    });
    await runtime.flush();
    const confirmed = events.map((payload) => decodeWireEvent(payload));
    expect(confirmed.some((event) => event.type === "round_finalized")).toBe(true);
    const finalized = confirmed.find((event) => event.type === "round_finalized");
    expect(finalized?.data.crash_bps).toBe("12000");
    expect(finalized?.data.crash_time_millis).toBe("100");
    const count = events.length;
    runtime.confirmFinalizedFromChain({
      roundId: 1n,
      instruction: "finalize_round",
      status: "finalized",
      signature: "chain-signature",
      observedAtMs: wallNow,
    });
    await runtime.flush();
    expect(events).toHaveLength(count);
    await runtime.stop();
    clock.advance(250);
    await runtime.flush();
    expect(events).toHaveLength(count);
    await runtime.close();
  });

  test("exposes a validated event-bus subscription", async () => {
    const bus = new InMemoryEventBus();
    const runtime = new EngineRuntime({ bus, heartbeatPeriodMs: 100_000 });
    const received: string[] = [];
    const unsubscribe = await runtime.subscribeBus((event) => {
      received.push(event.type);
    });
    runtime.heartbeat({ chain_commitment: "confirmed" });
    await runtime.flush();
    expect(received).toEqual(["heartbeat"]);
    unsubscribe();
    await runtime.close();
  });

  test("stays idle without a committed running round", async () => {
    const clock = new ManualClock();
    const bus = new InMemoryEventBus();
    const events: string[] = [];
    await bus.subscribe("crashooor:engine:events", (payload) => {
      events.push(payload);
    });
    const runtime = new EngineRuntime({
      bus,
      now: () => clock.now(),
      schedulerClock: clock,
      heartbeatPeriodMs: 100_000,
    });
    runtime.start();
    await Bun.sleep(0);
    clock.advance(500);
    await runtime.flush();
    expect(events).toHaveLength(0);
    await runtime.close();
  });
});

describe("finalization requests are broadcast", () => {
  test("emits the awaiting event when the reconciler asks for finalization", async () => {
    const bus = new InMemoryEventBus();
    const events: string[] = [];
    await bus.subscribe("crashooor:engine:events", (payload) => {
      events.push(payload);
    });
    const seed = new Uint8Array(32).fill(3);
    const runtime = new EngineRuntime({
      bus,
      controller: new RoundController({
        requireMerkleProof: false,
        now: () => Date.now(),
        outcome: () => ({
          outcomeU: 1n,
          crashBps: 12_000n,
          instantCrash: false,
          crashTimeMillis: 100n,
        }),
      }),
      now: () => Date.now(),
      heartbeatPeriodMs: 100_000,
    });
    runtime.start();
    runtime.commitRound({
      roundId: 5n,
      seedCommitment: seedCommitment(seed),
      merkleRoot: new Uint8Array(32).fill(1),
      merkleDepth: 24,
      merkleTreeSize: 16_777_216n,
      payoutCapLamports: 1_000_000n,
    });
    runtime.startRound(seed, Date.now() - 60_000);
    expect(runtime.requestFinalization(Date.now())).not.toBeNull();
    await runtime.flush();
    const decoded = events.map((payload) => decodeWireEvent(payload));
    const ready = decoded.find((event) => event.type === "round_ready_to_finalize");
    expect(ready).toBeDefined();
    expect(ready?.scope).toBe("public");
    expect(ready?.data.phase).toBe("awaiting_finalization");
    expect(ready?.data.finalization_required).toBe(true);
    expect(ready?.data.crash_bps).toBeUndefined();
    expect(ready?.data.crash_time_millis).toBeUndefined();
    await runtime.close();
  });
});
