import { describe, expect, test } from "bun:test";
import { JobConflictError, JobStore } from "../src";

describe("durable job store", () => {
  test("deduplicates identical jobs and rejects collision variants", () => {
    const store = new JobStore();
    const first = store.enqueue(
      {
        idempotencyKey: "key-1",
        action: "place_bet",
        roundId: 4n,
        player: "player",
        payload: { stake: 1 },
      },
      10,
    );
    const sameKey = store.enqueue(
      {
        idempotencyKey: "key-1",
        action: "place_bet",
        roundId: 4n,
        player: "player",
        payload: { stake: 1 },
      },
      11,
    );
    expect(() =>
      store.enqueue(
        {
          idempotencyKey: "key-1",
          action: "place_bet",
          roundId: 4n,
          player: "player",
          payload: { stake: 2 },
        },
        12,
      ),
    ).toThrow(JobConflictError);
    expect(() =>
      store.enqueue(
        {
          idempotencyKey: "key-1",
          action: "close_betting",
          roundId: 4n,
          player: "player",
          payload: { stake: 1 },
        },
        13,
      ),
    ).toThrow(JobConflictError);
    expect(
      store.enqueue(
        {
          idempotencyKey: "key-2",
          action: "place_bet",
          roundId: 4n,
          player: "player",
          payload: { stake: 3 },
        },
        13,
      ).idempotencyKey,
    ).toBe("key-2");
    expect(() =>
      store.enqueue(
        {
          idempotencyKey: "key-3",
          action: "close_betting",
          roundId: 4n,
          player: "player",
          payload: { stake: 1 },
        },
        14,
      ),
    ).not.toThrow();
    expect(sameKey.idempotencyKey).toBe(first.idempotencyKey);
    expect(store.claimNext(10)?.idempotencyKey).toBe("key-1");
    store.close();
  });

  test("persists signed bytes and blocks replacement until unknown expiry", () => {
    const store = new JobStore();
    const job = store.enqueue({
      idempotencyKey: "key",
      action: "close_betting",
      roundId: 1n,
      payload: {},
    });
    const claimed = store.claimNext() as typeof job;
    const signed = store.markSigned(
      claimed,
      { signature: "sig", blockhash: "hash", lastValidBlockHeight: 10n, transaction: "base64" },
      20,
    );
    expect(signed.status).toBe("submitted");
    expect(signed.signedTransaction).toBe("base64");
    expect(() => store.prepareReplacementAfterExpiry(signed, 30)).toThrow("unknown");
    const unknown = store.markExpiredUnknown(signed, 40);
    expect(unknown.status).toBe("expired_unknown");
    const replacement = store.prepareReplacementAfterExpiry(unknown, 50, 41);
    expect(replacement.status).toBe("retry");
    expect(replacement.signedTransaction).toBeNull();
    store.close();
  });

  test("leases claimed jobs and submitted reconciliations", () => {
    const store = new JobStore();
    store.enqueue({ idempotencyKey: "job", action: "close_betting", payload: {} }, 0);
    const firstClaim = store.claimNext(0);
    expect(firstClaim?.attempts).toBe(1);
    expect(store.claimNext(29_999)).toBeNull();
    const reclaimed = store.claimNext(30_000);
    expect(reclaimed?.attempts).toBe(2);
    if (!reclaimed) throw new Error("expected reclaimed job");
    store.markSigned(
      reclaimed,
      {
        signature: "sig",
        blockhash: "hash",
        lastValidBlockHeight: 100n,
        transaction: "base64",
      },
      30_000,
    );
    expect(store.claimSubmitted(30_000)?.signature).toBe("sig");
    expect(store.claimSubmitted(30_999)).toBeNull();
    expect(store.claimSubmitted(31_000)?.signature).toBe("sig");
    store.close();
  });

  test("stores outbox and inbox events exactly once", () => {
    const store = new JobStore();
    store.recordOutbox("event-1", { ok: true });
    store.recordOutbox("event-1", { ok: false });
    expect(store.claimOutbox(100, 0)).toHaveLength(1);
    expect(store.claimOutbox(100, 1)).toHaveLength(0);
    const reclaimed = store.claimOutbox(100, 30_000);
    expect(reclaimed).toHaveLength(1);
    store.markOutboxPublished(reclaimed[0].id, 30_001);
    expect(store.claimOutbox(100, 30_002)).toHaveLength(0);
    expect(store.recordInbox("event-1", { ok: true })).toBe(true);
    expect(store.hasInbox("event-1")).toBe(true);
    expect(store.recordInbox("event-1", { ok: true })).toBe(false);
    store.close();
  });
});
