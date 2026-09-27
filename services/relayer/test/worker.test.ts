import { describe, expect, test } from "bun:test";
import { RelayerWorker } from "../src";

describe("relayer worker", () => {
  test("isolates task errors and stops its poll loop", async () => {
    let calls = 0;
    const errors: unknown[] = [];
    const worker = new RelayerWorker({
      relayer: {
        processNext: async () => {
          calls += 1;
          if (calls === 1) throw new Error("transient task failure");
          return null;
        },
      },
      pollIntervalMs: 1,
      onError: (error) => errors.push(error),
    });
    worker.start();
    await Bun.sleep(8);
    await worker.stop();
    expect(worker.isRunning).toBe(false);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(errors).toHaveLength(1);
  });

  test("stops promptly while sleeping", async () => {
    let sleeping = false;
    const worker = new RelayerWorker({
      relayer: { processNext: async () => null },
      pollIntervalMs: 60_000,
      sleep: async (_milliseconds, signal) => {
        sleeping = true;
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
        });
      },
    });
    worker.start();
    await Bun.sleep(1);
    expect(sleeping).toBe(true);
    await worker.stop();
    expect(worker.isRunning).toBe(false);
  });

  test("can be started again after a clean stop", async () => {
    let calls = 0;
    const worker = new RelayerWorker({
      relayer: {
        processNext: async () => {
          calls += 1;
          return null;
        },
      },
      pollIntervalMs: 60_000,
    });
    worker.start();
    await Bun.sleep(0);
    await worker.stop();
    worker.start();
    await Bun.sleep(0);
    await worker.stop();
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});
