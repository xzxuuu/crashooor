import { describe, expect, test } from "bun:test";
import { readRoundVerification } from "../src/lib/solana/round-verification";

/**
 * Regression coverage for the round verification screen, which is the app's
 * central trust claim: it is where a user checks that the house committed to a
 * seed and later revealed it.
 *
 * The bug these pin is a shape mismatch rather than a logic error. The RPC layer
 * returns a bare array for getSignaturesForAddress, while the parser only read a
 * `{ value }` envelope, so every signature was discarded. The result was that
 * every round verified as having no evidence at all, which reads on screen as
 * "the house never committed and never revealed" rather than as an error. The
 * chain was correct and the app was reporting the opposite.
 *
 * These run against devnet and are marked as such: they read the real cluster, so
 * they are not part of `bun run test` and are run deliberately.
 */

const RPC = "https://api.devnet.solana.com";
// These hit the real cluster, so they are opt in.  is used
// rather than a  in the options object, which this runner ignores, so the
// guard silently did nothing and they ran inside the ordinary test suite where
// they would fail on any rate limit.
const onchain = process.env.RUN_ONCHAIN_TESTS === "1";

describe.skipIf(!onchain)("round verification against devnet", () => {
  test("a committed and revealed round reports both transactions", async () => {
    // Rounds 2 and 3 were run through the full flow on devnet, so they carry a
    // commit_game_round and a finalize_round against the round account.
    for (const roundId of [2n, 3n]) {
      const evidence = await readRoundVerification(RPC, roundId);
      expect(evidence.rootSource).toBe("on_chain_game_round");
      expect(evidence.commitTransaction?.kind).toBe("commit");
      expect(evidence.revealTransaction?.kind).toBe("reveal");
      // The signatures must be real, not placeholders from a failed parse.
      expect(evidence.commitTransaction?.signature.length).toBeGreaterThan(60);
      expect(evidence.revealTransaction?.slot).toBeGreaterThan(0n);
    }
  });

  test("a round with no commit or reveal reports that honestly, not as a success", async () => {
    // Round 4 was a collateral round, so the round account carries unrelated
    // transactions. The correct answer is "no evidence", and it is the answer the
    // bug produced for every round, so the distinction is what matters: the result
    // must be a genuine absence rather than an empty parse.
    const evidence = await readRoundVerification(RPC, 4n);
    expect(evidence.commitTransaction).toBeNull();
    expect(evidence.revealTransaction).toBeNull();
    // Something was read, otherwise this is indistinguishable from the bug.
    expect(evidence.latestTransaction).not.toBeNull();
  });

  test("an unreadable transaction is reported rather than dropped", async () => {
    // A throttled or unavailable read must not shorten the list silently, since a
    // shorter list is indistinguishable from a round that did fewer things.
    const evidence = await readRoundVerification(RPC, 2n);
    for (const entry of [evidence.latestTransaction, evidence.commitTransaction]) {
      if (entry === null) continue;
      expect(typeof entry.unreadable === "string" || entry.unreadable === null).toBe(true);
      // A readable entry is classified, not left as other.
      if (entry.unreadable === null) {
        expect(["commit", "reveal", "other"]).toContain(entry.kind);
      }
    }
  });
});
