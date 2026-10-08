import { describe, expect, test } from "bun:test";
import { JobStore, Relayer, type RelayerOptions } from "../src";

/**
 * A transaction the chain rejected cannot be retried as it stands. The signed bytes are
 * the same bytes, so the same signature goes back and the program turns it away for the same
 * reason, every time, until the budget runs out. What changes between attempts is the
 * chain's state, so the only retry that can succeed is a freshly built one.
 *
 * This is not hypothetical. commit_game_round for the round after a finalized one raced the
 * previous round's settlement, was rejected once, and was terminal: the house had no active
 * round and nothing was ever going to open another, reported by nothing at all.
 */
const REJECTED = {
  slot: 5n,
  confirmations: 1n,
  err: { InstructionError: [0, { Custom: 1 }] },
  confirmationStatus: "finalized" as const,
};

/**
 * A clock the test moves by hand. Claiming a job waits for its lease to lapse, which is the
 * whole point of the lease, so a test that stands still would never claim anything.
 */
let clock = 100;

function setup(overrides: Partial<RelayerOptions> = {}): { store: JobStore; relayer: Relayer } {
  const store = new JobStore();
  const relayer = new Relayer({
    store,
    rpc: {
      getLatestBlockhash: async () => ({ blockhash: "hash", lastValidBlockHeight: 20n }),
      getBlockHeight: async () => 5n,
      getSlot: async () => 5n,
      getSignatureStatuses: async () => [REJECTED],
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
    resolver: { resolve: async () => ({ instructions: [], feePayer: {} as never, signers: [] }) },
    now: overrides.now ?? (() => clock),
    sleep: overrides.sleep ?? (async () => undefined),
  });
  return { store, relayer };
}

async function submitAndReject(store: JobStore, relayer: Relayer): Promise<void> {
  clock = 100;
  store.enqueue({
    idempotencyKey: "commit_game_round:1196",
    action: "commit_game_round",
    roundId: 1196n,
    payload: {},
  });
  const claimed = store.claimNext();
  if (claimed === null) throw new Error("expected a claimable job");
  await relayer.processJob(claimed);
}

describe("a transaction the chain rejected", () => {
  test("is rebuilt rather than left with the bytes that were refused", async () => {
    const { store, relayer } = setup();
    await submitAndReject(store, relayer);
    // The rejection is only visible once the submitted transaction is reconciled.
    clock += 60_000;
    const submitted = store.claimSubmitted();
    if (submitted === null) throw new Error("expected the job to be submitted");
    const after = await relayer.processJob(submitted);

    expect(after.status).toBe("retry");
    // The refused signature and its bytes are cleared, so the next attempt builds anew
    // against a blockhash and a chain state that have both moved on. Leaving them would
    // replay the same rejected transaction under the same signature.
    expect(after.signature).toBeNull();
    expect(after.signedTransaction).toBeNull();
    // The chain's own reason survives, so an operator is not left with a bare status.
    expect(after.errorCode).toContain("Custom");
  });

  test("keeps the same idempotency key, so the retry cannot become a second action", async () => {
    const { store, relayer } = setup();
    await submitAndReject(store, relayer);
    clock += 60_000;
    const submitted = store.claimSubmitted();
    if (submitted === null) throw new Error("expected the job to be submitted");
    const after = await relayer.processJob(submitted);
    expect(after.idempotencyKey).toBe("commit_game_round:1196");

    // And the key is still occupied, so a fresh enqueue of the same step is recognized
    // rather than creating a duplicate.
    const existing = store.get("commit_game_round:1196");
    expect(existing?.status).toBe("retry");
  });

  test("becomes terminal once the rebuild budget is spent", async () => {
    const { store, relayer } = setup();
    await submitAndReject(store, relayer);

    // Each round trips: the rejection is seen while reconciling the submitted
    // transaction, which puts the job back in the queue, and the next claim builds and
    // sends a fresh one. Five rejections is the budget.
    for (let round = 1; round <= 5; round += 1) {
      clock += 60_000;
      const submitted = store.claimSubmitted();
      if (submitted === null) break;
      await relayer.processJob(submitted);

      clock += 60_000;
      const next = store.claimNext();
      if (next === null) break;
      expect(next.attempts).toBe(round + 1);
      await relayer.processJob(next);
    }

    const final = store.get("commit_game_round:1196");
    expect(final?.status).toBe("failed");
    expect(final?.attempts).toBe(5);
  });
});
