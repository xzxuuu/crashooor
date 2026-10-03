import { describe, expect, test } from "bun:test";
import { JobStore } from "../src/jobs";

/**
 * The relayer's idempotency lives in the job table, so the prune has exactly one rule
 * that matters: it may delete a duplicated record of an attempt, and it may never
 * delete a job. A pruned job would let a duplicate enqueue run the same action twice,
 * which for a payout means paying twice.
 *
 * The rows being pruned are the ones nothing reads. Every signed transaction is written
 * twice, once in the job and once in transaction_attempts, and the second copy grew for
 * the lifetime of the database with nothing reading it.
 */
function store(): JobStore {
  return new JobStore(":memory:");
}

function enqueue(
  s: JobStore,
  roundId: number,
  extra: Partial<Parameters<JobStore["enqueue"]>[0]> = {},
) {
  return s.enqueue({
    idempotencyKey: `finalize_round:${roundId}`,
    action: "finalize_round",
    roundId,
    player: null,
    payload: { roundId: String(roundId) },
    ...extra,
  });
}

describe("attempt retention", () => {
  test("drops settled attempts older than the cutoff and keeps the jobs", () => {
    const s = store();
    const old = Date.now() - 48 * 3_600_000;
    for (const roundId of [1, 2, 3]) {
      enqueue(s, roundId);
      s.markSigned(
        s.get(`finalize_round:${roundId}`)!,
        {
          signature: `sig${roundId}`,
          transaction: "AQID",
          blockhash: "bh",
          lastValidBlockHeight: 1n,
        },
        old,
      );
      s.markConfirmed(s.get(`finalize_round:${roundId}`)!, 100n, "finalized", old);
    }
    const before = s.counts();
    expect(before.attempts).toBe(3);
    expect(before.jobs).toBe(3);

    const removed = s.pruneSettledAttempts(Date.now() - 24 * 3_600_000);
    expect(removed).toBe(3);

    const after = s.counts();
    expect(after.attempts).toBe(0);
    // The whole point: the job survives, so the same enqueue is still idempotent.
    expect(after.jobs).toBe(3);
    for (const roundId of [1, 2, 3]) {
      expect(s.get(`finalize_round:${roundId}`)).not.toBeNull();
    }
  });

  test("leaves unsettled jobs' attempts alone", () => {
    // A pending, retrying or failed job still needs its attempt row: it is what a
    // rebroadcast is made from and what an operator inspects when something is stuck.
    // Signing is what records an attempt, so every job here is signed and none settled.
    const s = store();
    const old = Date.now() - 48 * 3_600_000;
    for (const roundId of [1, 2, 3]) {
      enqueue(s, roundId);
      s.markSigned(
        s.get(`finalize_round:${roundId}`)!,
        {
          signature: `sig${roundId}`,
          transaction: "AQID",
          blockhash: "bh",
          lastValidBlockHeight: 1n,
        },
        old,
      );
    }
    s.markFailed(s.get("finalize_round:3")!, "boom", old);
    expect(s.counts().attempts).toBe(3);

    // All three are old, and a failure is not settled, so nothing may go.
    expect(s.pruneSettledAttempts(Date.now() - 24 * 3_600_000)).toBe(0);
    expect(s.counts().attempts).toBe(3);
    expect(s.counts().jobs).toBe(3);
  });

  test("keeps recent attempts even when the job has settled", () => {
    const s = store();
    enqueue(s, 1);
    s.markSigned(
      s.get("finalize_round:1")!,
      { signature: "s", transaction: "AQID", blockhash: "bh", lastValidBlockHeight: 1n },
      Date.now(),
    );
    s.markConfirmed(s.get("finalize_round:1")!, 100n, "finalized", Date.now());

    // Nothing is old yet, so a prune now must be a no-op rather than emptying the table.
    expect(s.pruneSettledAttempts(Date.now() - 24 * 3_600_000)).toBe(0);
    expect(s.counts().attempts).toBe(1);
  });
});
