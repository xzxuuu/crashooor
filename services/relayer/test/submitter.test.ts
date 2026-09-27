import { describe, expect, test } from "bun:test";
import { JobStore, Relayer, type RelayerOptions } from "../src";

function claim(store: JobStore) {
  const job = store.claimNext();
  if (!job) throw new Error("expected a claimable job");
  return job;
}

function getJob(store: JobStore, key: string) {
  const job = store.get(key);
  if (!job) throw new Error("expected a stored job");
  return job;
}

function setup(overrides: Partial<RelayerOptions> = {}): {
  store: JobStore;
  relayer: Relayer;
  sent: string[];
} {
  const store = overrides.store ?? new JobStore();
  const sent: string[] = [];
  const baseRpc = {
    getLatestBlockhash: async () => ({ blockhash: "hash", lastValidBlockHeight: 20n }),
    getBlockHeight: async () => 5n,
    getSlot: async () => 5n,
    getSignatureStatuses: async () => [
      { slot: 5n, confirmations: 1n, err: null, confirmationStatus: "confirmed" as const },
    ],
    sendTransaction: async (transaction: string) => {
      sent.push(transaction);
      return "sig";
    },
    getTransaction: async () => null,
    getRecentPrioritizationFees: async () => [],
    getSignaturesForAddress: async () => [],
    getAccountInfo: async () => null,
  };
  const rpc = { ...baseRpc, ...overrides.rpc } as unknown as RelayerOptions["rpc"];
  const executor = overrides.executor ?? {
    buildAndSign: async () => ({
      transaction: "base64",
      signature: "sig",
      blockhash: "hash",
      lastValidBlockHeight: 20n,
    }),
  };
  const relayer = new Relayer({
    store,
    rpc,
    executor,
    resolver: overrides.resolver ?? {
      resolve: async () => ({ instructions: [], feePayer: {} as never, signers: [] }),
    },
    now: overrides.now ?? (() => 100),
    sleep: overrides.sleep ?? (async () => undefined),
    maxFeeLamports: overrides.maxFeeLamports,
  });
  return { store, relayer, sent };
}

describe("relayer lifecycle", () => {
  test("signs once, submits, and stores the submitted transaction", async () => {
    const { store, relayer, sent } = setup();
    const enqueued = store.enqueue({
      idempotencyKey: "key",
      action: "close_betting",
      roundId: 1n,
      payload: {},
    });
    const result = await relayer.processJob(claim(store));
    expect(result.idempotencyKey).toBe(enqueued.idempotencyKey);
    expect(result.status).toBe("submitted");
    expect(result.signedTransaction).toBe("base64");
    expect(sent).toEqual(["base64"]);
    store.close();
  });

  test("does not build a replacement while a signed transaction is unknown", async () => {
    const store = new JobStore();
    store.enqueue({
      idempotencyKey: "key",
      action: "close_betting",
      roundId: 1n,
      payload: {},
    });
    let builds = 0;
    const lifecycle = new Relayer({
      store,
      rpc: {
        getLatestBlockhash: async () => ({ blockhash: "hash", lastValidBlockHeight: 20n }),
        getBlockHeight: async () => 21n,
        getSlot: async () => 5n,
        getSignatureStatuses: async () => [null],
        sendTransaction: async () => "sig",
        getTransaction: async () => null,
        getRecentPrioritizationFees: async () => [],
        getSignaturesForAddress: async () => [],
        getAccountInfo: async () => null,
      },
      executor: {
        buildAndSign: async () => {
          builds += 1;
          return {
            transaction: "base64",
            signature: "sig",
            blockhash: "hash",
            lastValidBlockHeight: 20n,
          };
        },
      },
      resolver: { resolve: async () => ({ instructions: [], feePayer: {} as never, signers: [] }) },
      now: () => 100,
      sleep: async () => undefined,
    });
    const submitted = lifecycle.processJob(claim(store));
    await submitted;
    const unknown = await lifecycle.reconcileAndRebroadcast(getJob(store, "key"));
    expect(unknown.status).toBe("expired_unknown");
    expect(builds).toBe(1);
    expect(() => lifecycle.requeueAfterExpiry(getJob(store, "key"), true)).not.toThrow();
    expect(getJob(store, "key").status).toBe("retry");
    store.close();
  });

  test("fails closed when no resolver is configured", async () => {
    const store = new JobStore();
    const relayer = new Relayer({
      store,
      rpc: {
        getLatestBlockhash: async () => ({ blockhash: "hash", lastValidBlockHeight: 20n }),
        getBlockHeight: async () => 5n,
        getSlot: async () => 5n,
        getSignatureStatuses: async () => [],
        sendTransaction: async () => "sig",
        getTransaction: async () => null,
        getRecentPrioritizationFees: async () => [],
        getSignaturesForAddress: async () => [],
        getAccountInfo: async () => null,
      } as unknown as RelayerOptions["rpc"],
      executor: {
        buildAndSign: async () => ({
          transaction: "base64",
          signature: "sig",
          blockhash: "hash",
          lastValidBlockHeight: 20n,
        }),
      },
      now: () => 100,
    });
    store.enqueue({ idempotencyKey: "key", action: "close_betting", roundId: 1n, payload: {} });
    const result = await relayer.processJob(claim(store));
    expect(result.status).toBe("failed");
    expect(result.errorCode).toContain("resolver unavailable");
    store.close();
  });

  test("preserves an unknown outcome after a signed broadcast error", async () => {
    const { store, relayer } = setup({
      rpc: {
        sendTransaction: async () => {
          throw new Error("nonretryable broadcast failure");
        },
      } as unknown as RelayerOptions["rpc"],
    });
    store.enqueue({ idempotencyKey: "key", action: "close_betting", roundId: 1n, payload: {} });
    const result = await relayer.processJob(claim(store));
    expect(result.status).toBe("submitted");
    expect(result.errorCode).toBe("broadcast_outcome_unknown");
    store.close();
  });

  test("enforces the configured priority fee cap before signing", async () => {
    const { store, relayer } = setup({
      maxFeeLamports: 10n,
      resolver: {
        resolve: async () => ({
          instructions: [],
          feePayer: {} as never,
          signers: [],
          priorityFeeMicroLamports: 11n,
        }),
      },
    });
    store.enqueue({ idempotencyKey: "key", action: "close_betting", roundId: 1n, payload: {} });
    const result = await relayer.processJob(claim(store));
    expect(result.status).toBe("failed");
    expect(result.errorCode).toContain("priority fee");
    store.close();
  });

  test("marks finalized only when RPC reports finalized", async () => {
    const store = new JobStore();
    const { relayer: lifecycle } = setup({
      store,
      rpc: {
        getSignatureStatuses: async () => [
          { slot: 9n, confirmations: null, err: null, confirmationStatus: "finalized" as const },
        ],
      } as unknown as RelayerOptions["rpc"],
    });
    const job = store.enqueue({
      idempotencyKey: "key",
      action: "close_betting",
      roundId: 1n,
      payload: {},
    });
    store.markSigned(claim(store), {
      signature: "sig",
      blockhash: "hash",
      lastValidBlockHeight: 20n,
      transaction: "base64",
    });
    const result = await lifecycle.reconcileAndRebroadcast(getJob(store, job.idempotencyKey));
    expect(result.status).toBe("finalized");
    expect(result.observedSlot).toBe("9");
    store.close();
  });

  test("treats a missing signature status as unknown, not finalized", async () => {
    const store = new JobStore();
    const { relayer: lifecycle } = setup({
      store,
      rpc: {
        getSignatureStatuses: async () => [
          { slot: null, confirmations: null, err: null, confirmationStatus: null },
        ],
      } as unknown as RelayerOptions["rpc"],
    });
    const job = store.enqueue({
      idempotencyKey: "key",
      action: "close_betting",
      roundId: 1n,
      payload: {},
    });
    store.markSigned(claim(store), {
      signature: "sig",
      blockhash: "hash",
      lastValidBlockHeight: 20n,
      transaction: "base64",
    });
    const result = await lifecycle.reconcileAndRebroadcast(getJob(store, job.idempotencyKey));
    expect(result.status).toBe("submitted");
    store.close();
  });
});
