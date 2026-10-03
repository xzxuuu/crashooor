import type { Relayer } from "./submitter";

export type RelayerWorkerOptions = {
  relayer: Pick<Relayer, "processNext">;
  pollIntervalMs?: number;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  onError?: (error: unknown) => void;
  /** Periodic housekeeping, run off the poll loop so it cannot delay a job. */
  onMaintenance?: () => void | Promise<void>;
  maintenanceIntervalMs?: number;
};

function waitFor(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error("relayer worker stopped"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("relayer worker stopped"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class RelayerWorker {
  private readonly relayer: Pick<Relayer, "processNext">;
  private readonly pollIntervalMs: number;
  private readonly sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  private readonly onError: (error: unknown) => void;
  private readonly onMaintenance: (() => void | Promise<void>) | undefined;
  private readonly maintenanceIntervalMs: number;
  private lastMaintenanceAtMs = 0;
  private abortController: AbortController | null = null;
  private running = false;
  private loopPromise: Promise<void> | null = null;

  constructor(options: RelayerWorkerOptions) {
    this.relayer = options.relayer;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.onMaintenance = options.onMaintenance;
    this.maintenanceIntervalMs = options.maintenanceIntervalMs ?? 3_600_000;
    // Run the first pass one interval in, so starting the worker does not immediately
    // write to the database it has just opened.
    this.lastMaintenanceAtMs = Date.now();
    if (
      !Number.isFinite(this.pollIntervalMs) ||
      this.pollIntervalMs < 1 ||
      this.pollIntervalMs > 60_000
    ) {
      throw new Error("relayer poll interval is invalid");
    }
    this.sleep = options.sleep ?? waitFor;
    this.onError = options.onError ?? (() => undefined);
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();
    this.loopPromise = this.run(this.abortController.signal);
    void this.loopPromise.catch((error) => {
      this.running = false;
      this.reportError(error);
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abortController?.abort();
    await this.loopPromise?.catch(() => undefined);
    this.loopPromise = null;
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (this.running) {
      try {
        await this.relayer.processNext();
      } catch (error) {
        this.reportError(error);
      }
      await this.maybeRunMaintenance();
      if (this.running) {
        try {
          await this.sleep(this.pollIntervalMs, signal);
        } catch (error) {
          if (this.running) this.reportError(error);
        }
      }
    }
  }

  private async maybeRunMaintenance(): Promise<void> {
    const maintenance = this.onMaintenance;
    if (maintenance === undefined) return;
    if (Date.now() - this.lastMaintenanceAtMs < this.maintenanceIntervalMs) return;
    this.lastMaintenanceAtMs = Date.now();
    try {
      await maintenance();
    } catch (error) {
      // Housekeeping that fails is not a reason to stop relaying.
      this.reportError(error);
    }
  }

  private reportError(error: unknown): void {
    try {
      this.onError(error);
    } catch {}
  }
}
