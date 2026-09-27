import { describe, expect, test } from "bun:test";
import {
  BPS_DENOMINATOR,
  buildMerkleLevelsFromCommitments,
  CHAIN_DOMAIN,
  deriveOutcome,
  firstSeed,
  instantThreshold,
  merkleRootFromLevels,
  nextSeed,
  proofFromLevels,
  Q,
  seedCommitment,
} from "../src";
import {
  bytesToHex,
  crashTimeMillis,
  firstSeedBrowser,
  hexToBytes,
  nextSeedBrowser,
  outcomeFromU,
  parseTargetBps,
  parseU64Decimal,
  seedCommitmentBrowser,
  u64LE,
  verifyMerkleInclusion,
  verifyOutcomeHex,
} from "../src/browser-verifier";

const zeroSeed = new Uint8Array(32);
const master = new Uint8Array(32).map((_, index) => index);

function seedHex(value: Uint8Array): string {
  return bytesToHex(value);
}

describe("browser verifier", () => {
  test("matches the frozen Rust and protocol outcome vectors", async () => {
    const vectors = [
      {
        seed: zeroSeed,
        roundId: 0,
        u: 3_449_671_850_749_236n,
        bps: 26_766n,
        instant: false,
        time: 16_409n,
      },
      {
        seed: zeroSeed,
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
      const browser = await verifyOutcomeHex(seedHex(vector.seed), vector.roundId.toString());
      const protocol = deriveOutcome(vector.seed, vector.roundId);
      expect(browser.outcomeU).toBe(vector.u);
      expect(browser.crashBps).toBe(vector.bps);
      expect(browser.instantCrash).toBe(vector.instant);
      expect(browser.crashTimeMillis).toBe(vector.time);
      expect(browser.outcomeU).toBe(protocol.outcomeU);
      expect(browser.crashBps).toBe(protocol.crashBps);
      expect(browser.crashTimeMillis).toBe(protocol.crashTimeMillis);
    }
  });

  test("validates malformed input and the instant and cap boundaries", () => {
    expect(() => hexToBytes("00", 32)).toThrow("32 bytes");
    expect(() => hexToBytes("zz", 1)).toThrow("hexadecimal");
    expect(() => parseU64Decimal("-1")).toThrow("unsigned");
    expect(() => parseU64Decimal("18446744073709551616")).toThrow("u64");
    expect(() => parseTargetBps("0.9999")).toThrow("between");
    expect(() => parseTargetBps("100")).toThrow("between");
    expect(outcomeFromU(instantThreshold() - 1n).instantCrash).toBe(true);
    expect(outcomeFromU(instantThreshold()).instantCrash).toBe(false);
    expect(outcomeFromU(instantThreshold()).crashBps).toBe(1_000_000n);
    expect(outcomeFromU(Q - 1n).crashBps).toBe(BPS_DENOMINATOR);
    expect(crashTimeMillis(1_000_000n)).toBe(76_752n);
    expect(() => u64LE(Number.MAX_SAFE_INTEGER + 2)).toThrow("safe integer");
  });

  test("keeps seed-chain derivation identical without Node crypto", async () => {
    const s0 = await firstSeedBrowser(master);
    const s1 = await nextSeedBrowser(s0);
    expect(bytesToHex(s0)).toBe(bytesToHex(firstSeed(CHAIN_DOMAIN, master)));
    expect(bytesToHex(s1)).toBe(bytesToHex(nextSeed(CHAIN_DOMAIN, s0)));
  });

  test("verifies Merkle direction, depth, commitment, and tampering", async () => {
    const seeds = [
      new Uint8Array(32).fill(1),
      new Uint8Array(32).fill(2),
      new Uint8Array(32).fill(3),
      new Uint8Array(32).fill(4),
    ];
    const commitments = seeds.map((seed) => seedCommitment(seed));
    const levels = buildMerkleLevelsFromCommitments(commitments);
    const root = merkleRootFromLevels(levels);
    const proof = proofFromLevels(levels, 2, 2);
    const verified = await verifyMerkleInclusion({
      seed: seeds[2],
      proof,
      depth: 2,
      leafIndex: 2,
      expectedRoot: root,
    });
    expect(verified.verified).toBe(true);
    expect(verified.error).toBeNull();

    const wrongDirection = [proof[1], proof[0]];
    const directional = await verifyMerkleInclusion({
      seed: seeds[2],
      proof: wrongDirection,
      depth: 2,
      leafIndex: 2,
      expectedRoot: root,
    });
    expect(directional.verified).toBe(false);

    const tampered = proof.map((value) => new Uint8Array(value));
    tampered[0][0] ^= 1;
    const tamperedResult = await verifyMerkleInclusion({
      seed: seeds[2],
      proof: tampered,
      depth: 2,
      leafIndex: 2,
      expectedRoot: root,
    });
    expect(tamperedResult.verified).toBe(false);

    const commitmentMismatch = await verifyMerkleInclusion({
      seed: seeds[2],
      commitment: new Uint8Array(32).fill(9),
      proof,
      depth: 2,
      leafIndex: 2,
      expectedRoot: root,
    });
    expect(commitmentMismatch.verified).toBe(false);
    expect(commitmentMismatch.error).toBe("seed commitment mismatch");
    await expect(
      verifyMerkleInclusion({
        seed: seeds[2],
        proof,
        depth: 3,
        leafIndex: 2,
        expectedRoot: root,
      }),
    ).rejects.toThrow("depth");
    expect(bytesToHex(await seedCommitmentBrowser(seeds[2]))).toBe(bytesToHex(commitments[2]));
  });

  test("binds a result to the exact seed and round", async () => {
    const first = await verifyOutcomeHex(seedHex(zeroSeed), "7");
    const wrongRound = await verifyOutcomeHex(seedHex(zeroSeed), "8");
    const wrongSeed = await verifyOutcomeHex(seedHex(new Uint8Array(32).fill(1)), "7");
    expect(first.digestHex).not.toBe(wrongRound.digestHex);
    expect(first.digestHex).not.toBe(wrongSeed.digestHex);
    expect(first.seedCommitmentHex).toBe(bytesToHex(seedCommitment(zeroSeed)));
  });
});
