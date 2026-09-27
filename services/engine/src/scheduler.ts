import { TICK_PERIOD_MS } from "@crashooor/protocol";

export type SchedulerClock = {
  now: () => number;
  sleepUntil: (deadline: number, signal?: AbortSignal) => Promise<void>;
};

export type ScheduledTick = {
  slot: number;
  scheduledAt: number;
  observedAt: number;
  missedTicks: number;
  coalescedTicks: number;
  wakeErrorMs: number;
};

export type SchedulerOptions = {
  periodMs?: number;
  maxCatchUpTicks?: number;
  clock?: SchedulerClock;
  onTick: (tick: ScheduledTick) => void | Promise<void>;
};

function defaultClock(): SchedulerClock {
  return {
    now: () => performance.now(),
    sleepUntil: async (deadline, signal) => {
      const delay = Math.max(0, deadline - performance.now());
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("scheduler stopped"));
          },
          { once: true },
        );
      });
    },
  };
}

export class DriftFreeScheduler {
  private readonly periodMs: number;
  private readonly maxCatchUpTicks: number;
  private readonly clock: SchedulerClock;
  private readonly onTick: SchedulerOptions["onTick"];
  private abortController: AbortController | null = null;
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private origin = 0;
  private lastSlot = -1;

  constructor(options: SchedulerOptions) {
    this.periodMs = options.periodMs ?? TICK_PERIOD_MS;
    this.maxCatchUpTicks = options.maxCatchUpTicks ?? 2;
    this.clock = options.clock ?? defaultClock();
    this.onTick = options.onTick;
    if (this.periodMs <= 0 || this.maxCatchUpTicks < 1) {
      throw new Error("scheduler periods must be positive");
    }
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): Promise<void> {
    if (this.running && this.loopPromise) {
      return this.loopPromise;
    }
    this.abortController = new AbortController();
    this.running = true;
    this.origin = this.clock.now();
    this.lastSlot = -1;
    const promise = this.run(this.abortController.signal);
    this.loopPromise = promise;
    return promise;
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abortController?.abort();
    const promise = this.loopPromise;
    await promise?.catch(() => undefined);
    if (this.loopPromise === promise) {
      this.loopPromise = null;
    }
  }

  private async run(signal: AbortSignal): Promise<void> {
    let nextDeadline = this.origin;
    while (this.running) {
      try {
        await this.clock.sleepUntil(nextDeadline, signal);
      } catch {
        if (!this.running) return;
        throw new Error("scheduler clock failed");
      }
      if (!this.running) return;
      const observedAt = this.clock.now();
      const slot = Math.floor((observedAt - this.origin) / this.periodMs);
      if (slot > this.lastSlot) {
        const missedTicks = Math.max(0, slot - this.lastSlot - 1);
        const tick: ScheduledTick = {
          slot,
          scheduledAt: this.origin + slot * this.periodMs,
          observedAt,
          missedTicks,
          coalescedTicks: Math.max(0, missedTicks - this.maxCatchUpTicks),
          wakeErrorMs: observedAt - (this.origin + slot * this.periodMs),
        };
        await this.onTick(tick);
        this.lastSlot = slot;
      }
      nextDeadline = this.origin + (this.lastSlot + 1) * this.periodMs;
    }
  }
}

export function nextDeadline(origin: number, slot: number, periodMs = TICK_PERIOD_MS): number {
  return origin + (slot + 1) * periodMs;
}
