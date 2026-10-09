import { describe, expect, test } from "bun:test";
import {
  BPS_DENOMINATOR,
  CHAIN_DOMAIN,
  chainLeafHash,
  deriveOutcome,
  exactGrossEvNumerator,
  firstSeed,
  fromHex,
  instantThreshold,
  MAX_CRASH_BPS,
  nextSeed,
  outcomeFromU,
  Q,
  seedCommitment,
  toHex,
} from "../src";

const master = new Uint8Array(32);
master.set([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
  27, 28, 29, 30, 31,
]);

describe("frozen chain and outcome", () => {
  test("matches the outcome the deployed program computed on devnet", () => {
    // The strongest available cross check between this reference implementation
    // and the on-chain one. Round 2 of the devnet rehearsal used a seed of
    // 0x5a repeated 32 times, and finalize_round on
    // 9yRyfQnLjSZMj8P2bDtLRVZHkv9ccnenYkg9okie9x6f reported crashBps 17510 at
    // 9336ms. If the HMAC domain, the round id encoding, the >> 11 shift, the
    // crash point formula or the timing curve drift between the two
    // implementations, this fails.
    const outcome = deriveOutcome(new Uint8Array(32).fill(0x5a), 2n);
    expect(outcome.outcomeU).toBe(5_201_847_520_479_607n);
    expect(outcome.crashBps).toBe(17_510n);
    expect(outcome.instantCrash).toBe(false);
    expect(outcome.crashTimeMillis).toBe(9_336n);
  });

  test("continues the exact ten-million-leaf chain", () => {
    const s0 = firstSeed(CHAIN_DOMAIN, master);
    const s1 = nextSeed(CHAIN_DOMAIN, s0);
    const s2 = nextSeed(CHAIN_DOMAIN, s1);
    expect(toHex(s0)).toBe("b7aaddeef323744da0a35ec6af246d047e22828db723529f2b90773c5996c2d1");
    expect(toHex(s1)).toBe("ccece7c0ea68ba282d07d857a35770064d9bac0cdba786731b14c1cd6b851e60");
    expect(toHex(s2)).toBe("ca4a5568bac395d29fc318eea150a7a50dc05c4fc02106b217ded9afa17e3305");
  });

  test("matches the Rust deterministic outcome vectors", () => {
    const vectors = [
      {
        seed: new Uint8Array(32),
        roundId: 0,
        u: 3_449_671_850_749_236n,
        bps: 26_766n,
        instant: false,
        time: 16_409n,
      },
      {
        seed: new Uint8Array(32),
        roundId: 10,
        u: 69_626_504_525_288n,
        bps: 10_000n,
        instant: true,
        time: 0n,
      },
      {
        seed: new Uint8Array(32).fill(7),
        roundId: 1,
        u: 6_664_571_911_272_216n,
        bps: 13_587n,
        instant: false,
        time: 5_108n,
      },
      {
        seed: new Uint8Array(32).fill(255),
        roundId: 42,
        u: 3_865_699_746_210_917n,
        bps: 23_781n,
        instant: false,
        time: 14_438n,
      },
    ];
    for (const vector of vectors) {
      const outcome = deriveOutcome(vector.seed, vector.roundId);
      expect(outcome.outcomeU).toBe(vector.u);
      expect(outcome.crashBps).toBe(vector.bps);
      expect(outcome.instantCrash).toBe(vector.instant);
      expect(outcome.crashTimeMillis).toBe(vector.time);
    }
  });

  test("matches the frozen exact EV oracle", () => {
    const center = 9_850n * Q;
    for (const target of [10_000n, 10_001n, 15_000n, 20_000n, 100_000n, 999_999n]) {
      const numerator = exactGrossEvNumerator(target);
      const difference = numerator > center ? numerator - center : center - numerator;
      expect(difference).toBeLessThanOrEqual(MAX_CRASH_BPS);
    }
    expect(outcomeFromU(instantThreshold() - 1n).instantCrash).toBe(true);
    expect(outcomeFromU(instantThreshold()).instantCrash).toBe(false);
    expect(outcomeFromU(Q - 1n).crashBps).toBe(BPS_DENOMINATOR);
  });

  test("hashes commitments with the Anchor prefixes", () => {
    const seed = new Uint8Array(32).fill(9);
    const commitment = seedCommitment(seed);
    expect(commitment).toHaveLength(32);
    expect(chainLeafHash(commitment)).toHaveLength(32);
    expect(toHex(fromHex(toHex(commitment)))).toBe(toHex(commitment));
  });
});
