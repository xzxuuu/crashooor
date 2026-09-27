import { describe, expect, test } from "bun:test";
import { DriftFreeScheduler, type ScheduledTick, type SchedulerClock } from "../src";

function immediateClock(step: number): SchedulerClock & { now: () => number } {
  let now = 0;
  return {
    now: () => now,
    sleepUntil: async (deadline) => {
      now = Math.max(now, deadline) + step;
    },
  };
}

describe("drift-free scheduler", () => {
  test("anchors deadlines to the origin instead of callback completion", async () => {
    const ticks: ScheduledTick[] = [];
    let scheduler: DriftFreeScheduler;
    scheduler = new DriftFreeScheduler({
      periodMs: 10,
      clock: immediateClock(0),
      onTick: (tick) => {
        ticks.push(tick);
        void scheduler.stop();
      },
    });
    await scheduler.start();
    expect(ticks[0].scheduledAt).toBe(0);
    expect(ticks[0].slot).toBe(0);
    expect(scheduler.isRunning).toBe(false);
  });

  test("reports absolute slots and missed ticks", async () => {
    const ticks: ScheduledTick[] = [];
    let now = 0;
    let sleeps = 0;
    const clock: SchedulerClock = {
      now: () => now,
      sleepUntil: async (deadline) => {
        sleeps += 1;
        now = sleeps === 1 ? 0 : deadline + 15;
      },
    };
    const scheduler: DriftFreeScheduler = new DriftFreeScheduler({
      periodMs: 10,
      maxCatchUpTicks: 3,
      clock,
      onTick: (tick) => {
        ticks.push(tick);
        if (ticks.length === 3) void scheduler.stop();
      },
    });
    await scheduler.start();
    expect(ticks.map((tick) => tick.slot)).toEqual([0, 2, 4]);
    expect(ticks[1].missedTicks).toBe(1);
    expect(ticks.every((tick) => tick.scheduledAt % 10 === 0)).toBe(true);
  });

  test("can restart after stop", async () => {
    let calls = 0;
    const scheduler: DriftFreeScheduler = new DriftFreeScheduler({
      periodMs: 1,
      clock: immediateClock(0),
      onTick: () => {
        calls += 1;
        if (calls === 1) void scheduler.stop();
        if (calls === 2) void scheduler.stop();
      },
    });
    await scheduler.start();
    await scheduler.start();
    expect(calls).toBe(2);
  });
});
