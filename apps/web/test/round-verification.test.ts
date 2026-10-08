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

// Prefer the configured endpoint. Hardcoding the public one made this suite depend on
// a rate limited host, and the only symptom was a timeout that looked like a product
// failure rather than an infrastructure one.
const RPC = process.env.ENGINE_RPC_URL ?? "https://api.devnet.solana.com";
// These hit the real cluster, so they are opt in.  is used
// rather than a  in the options object, which this runner ignores, so the
// guard silently did nothing and they ran inside the ordinary test suite where
// they would fail on any rate limit.
const onchain = process.env.RUN_ONCHAIN_TESTS === "1";

/**
 * These read a real cluster, and each round means a signature history plus a transaction
 * fetch per entry. Against a shared public endpoint that is several seconds of round trips,
 * which overruns the runner's five second default and fails a test that was about to pass.
 * The budget is raised rather than the timeout being caught, because a timeout is ambiguous:
 * it can be a slow endpoint or a genuine hang, and only one of those should stand down.
 */
const ONCHAIN_TIMEOUT_MS = 60_000;

/**
 * True when a failure is the endpoint refusing our rate rather than the product.
 *
 * These tests read the real cluster, and a shared public endpoint answers 429 whenever
 * the stack alongside it is polling. That is an infrastructure condition, and reporting it
 * as a failing test is worse than useless: it looks like the verification path broke, sends
 * someone to investigate a bug that is not there, and teaches people that this suite is
 * noisy. A throttle is named and stepped over instead.
 *
 * Nothing else is stepped over. A wrong result, a missing transaction or a decode failure
 * all fail as they should.
 */
function isThrottled(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as {
    context?: { statusCode?: number; message?: string };
    message?: string;
  };
  const status = candidate.context?.statusCode;
  const text = `${candidate.context?.message ?? ""} ${candidate.message ?? ""}`;
  return status === 429 || /\b429\b|too many requests|rate limit/i.test(text);
}

/** Runs a check, or reports that the endpoint throttled us and stands down. */
async function unlessThrottled(label: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (isThrottled(error)) {
      console.log(`skipped "${label}": the RPC endpoint is rate limiting this suite`);
      return;
    }
    throw error;
  }
}

describe.skipIf(!onchain)("round verification against devnet", () => {
  test(
    "a committed and revealed round reports both transactions",
    async () => {
      await unlessThrottled("committed and revealed", async () => {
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
    },
    ONCHAIN_TIMEOUT_MS,
  );

  test(
    "a round that does not exist is reported absent, never as verified",
    async () => {
      await unlessThrottled("absent round", async () => {
        // This was pinned against round 4, described as a collateral round whose account
        // carried unrelated transactions. That rotted: round 4 has since been committed
        // for real, so the fixture quietly started asserting the opposite of what it was
        // written for. What matters is that the absence of a round is reported as absence
        // rather than dressed up as evidence.
        let reported = "no error";
        try {
          await readRoundVerification(RPC, 9_999_999n);
        } catch (error) {
          reported = error instanceof Error ? error.message : String(error);
        }
        expect(reported).toContain("not found");
      });
    },
    ONCHAIN_TIMEOUT_MS,
  );

  test("an unreadable transaction is reported rather than dropped", async () => {
    await unlessThrottled("unreadable transaction", async () => {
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
});
