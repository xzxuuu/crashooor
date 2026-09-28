import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildMerkleLevelsFromCommitments,
  bytesEqual,
  CHAIN_DOMAIN,
  EMPTY_LEAF_HASH,
  firstSeed,
  merkleRootFromLevels,
  nextSeed,
  OUTCOME_DOMAIN,
  PROGRAM_ID,
  seedCommitment,
  toHex,
} from "@crashooor/protocol";
import { SeedFileReader } from "../src";

async function createFixture(): Promise<{
  directory: string;
  seeds: Uint8Array[];
  root: Uint8Array;
}> {
  const directory = await mkdtemp(join(tmpdir(), "crashooor-reader-"));
  await mkdir(join(directory, "levels"), { recursive: true });
  const seeds: Uint8Array[] = [];
  let seed = firstSeed(CHAIN_DOMAIN, new Uint8Array(32).fill(3));
  for (let index = 0; index < 4; index += 1) {
    seeds.push(seed);
    seed = nextSeed(CHAIN_DOMAIN, seed);
  }
  const commitments = seeds.map((value) => seedCommitment(value));
  const levels = buildMerkleLevelsFromCommitments(commitments);
  const root = merkleRootFromLevels(levels);
  await writeFile(
    join(directory, "leaves.bin"),
    Buffer.concat(seeds.map((value) => Buffer.from(value))),
  );
  for (let level = 0; level < levels.length; level += 1) {
    await writeFile(
      join(directory, "levels", `${level.toString().padStart(2, "0")}.bin`),
      Buffer.concat(levels[level].map((value) => Buffer.from(value))),
    );
  }
  await writeFile(
    join(directory, "manifest.json"),
    JSON.stringify({
      format: "crash-seed-chain",
      version: 1,
      program_id: PROGRAM_ID,
      chain_domain_hex: toHex(CHAIN_DOMAIN),
      outcome_domain_hex: toHex(OUTCOME_DOMAIN),
      leaf_count: 4,
      depth: 2,
      tree_size: 4,
      root: toHex(root),
      start_index: 0,
      end_index: 3,
      leaf_hash: "sha256(0x00||sha256(seed))",
      node_hash: "sha256(0x01||left||right)",
      padded_leaf_hash: toHex(EMPTY_LEAF_HASH),
      generated_at: new Date(0).toISOString(),
    }),
  );
  return { directory, seeds, root };
}

describe("seed file reader", () => {
  test("verifies every proof and manifest root", async () => {
    const fixture = await createFixture();
    const reader = await SeedFileReader.open(fixture.directory);
    try {
      const proof = await reader.readProof(2);
      expect(proof).toHaveLength(24);
      await reader.readManifestProof({ seed: fixture.seeds[2], proof, depth: 2, leafIndex: 2 });
      const corrupted = proof.map((value) => new Uint8Array(value));
      corrupted[0][0] ^= 1;
      await expect(
        reader.readManifestProof({
          seed: fixture.seeds[2],
          proof: corrupted,
          depth: 2,
          leafIndex: 2,
        }),
      ).rejects.toThrow("verification");
    } finally {
      await reader.close();
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  test("rejects a seed whose commitment is not the one the chain committed", async () => {
    // The seed reader proves against the manifest root and the reconciler picks
    // a seed by matching its commitment byte for byte against the chain. This
    // pins the second half: a manifest can be internally perfect and still
    // describe a tree the chain never committed, in which case the engine must
    // refuse to start a curve from it rather than derive an outcome the house
    // would reject.
    const fixture = await createFixture();
    const reader = await SeedFileReader.open(fixture.directory);
    try {
      const proof = await reader.readProof(2);
      const stranger = new Uint8Array(32).fill(0xee);
      await expect(
        reader.readManifestProof({
          seed: stranger,
          proof,
          depth: 2,
          leafIndex: 2,
        }),
      ).rejects.toThrow();

      // And the commitment the engine would derive for it is not any of the
      // manifest's, so the reconciler's byte comparison cannot match.
      const chainCommitment = seedCommitment(fixture.seeds[2]);
      expect(bytesEqual(seedCommitment(stranger), chainCommitment)).toBe(false);
    } finally {
      await reader.close();
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  test("rejects a corrupted root level and mismatched padding metadata", async () => {
    const rootFixture = await createFixture();
    await writeFile(join(rootFixture.directory, "levels", "02.bin"), new Uint8Array(32));
    await expect(SeedFileReader.open(rootFixture.directory)).rejects.toThrow("root");
    await rm(rootFixture.directory, { recursive: true, force: true });

    const metadataFixture = await createFixture();
    const manifestPath = join(metadataFixture.directory, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.padded_leaf_hash = "00".repeat(32);
    await writeFile(manifestPath, JSON.stringify(manifest));
    await expect(SeedFileReader.open(metadataFixture.directory)).rejects.toThrow("identity");
    await rm(metadataFixture.directory, { recursive: true, force: true });
  });
});
