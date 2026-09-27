import { type FileHandle, open, stat as pathStat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { MerkleProof } from "@crashooor/protocol";
import {
  bytesEqual,
  CHAIN_DOMAIN,
  chainLeafHash,
  DEFAULT_SEED_COUNT,
  EMPTY_LEAF_HASH,
  fromHex,
  MAX_MERKLE_DEPTH,
  merkleTreeInfo,
  OUTCOME_DOMAIN,
  PROGRAM_ID,
  seedCommitment,
  toHex,
  verifyMerkleProof,
} from "@crashooor/protocol";

export type SeedManifest = {
  format: "crash-seed-chain";
  version: 1;
  program_id: string;
  chain_domain_hex: string;
  outcome_domain_hex: string;
  leaf_count: number;
  depth: number;
  tree_size: number;
  root: string;
  start_index: number;
  end_index: number;
  leaf_hash: string;
  node_hash: string;
  padded_leaf_hash: string;
  generated_at: string;
};

function validateManifest(manifest: SeedManifest): void {
  if (manifest.format !== "crash-seed-chain" || manifest.version !== 1) {
    throw new Error("unsupported seed manifest");
  }
  if (
    !Number.isSafeInteger(manifest.leaf_count) ||
    manifest.leaf_count <= 0 ||
    manifest.leaf_count > Number(DEFAULT_SEED_COUNT) ||
    !Number.isInteger(manifest.depth) ||
    manifest.depth < 0 ||
    manifest.depth > MAX_MERKLE_DEPTH
  ) {
    throw new Error("invalid seed manifest dimensions");
  }
  const info = merkleTreeInfo(manifest.leaf_count);
  if (manifest.depth !== info.depth || manifest.tree_size !== Number(info.treeSize)) {
    throw new Error("seed manifest tree dimensions do not match the leaf count");
  }
  if (
    manifest.program_id !== PROGRAM_ID ||
    manifest.chain_domain_hex !== toHex(CHAIN_DOMAIN) ||
    manifest.outcome_domain_hex !== toHex(OUTCOME_DOMAIN) ||
    !/^[0-9a-fA-F]{64}$/.test(manifest.root) ||
    manifest.leaf_hash !== "sha256(0x00||sha256(seed))" ||
    manifest.node_hash !== "sha256(0x01||left||right)" ||
    typeof manifest.padded_leaf_hash !== "string" ||
    manifest.padded_leaf_hash.toLowerCase() !== toHex(EMPTY_LEAF_HASH) ||
    manifest.start_index < 0 ||
    manifest.end_index !== manifest.start_index + manifest.leaf_count - 1
  ) {
    throw new Error("seed manifest identity or range is invalid");
  }
}

export class SeedFileReader {
  private constructor(
    readonly directory: string,
    readonly manifest: SeedManifest,
    private readonly leaves: FileHandle,
    private readonly levels: FileHandle[],
  ) {}

  static async open(directory: string): Promise<SeedFileReader> {
    const manifest = JSON.parse(
      await readFile(join(directory, "manifest.json"), "utf8"),
    ) as SeedManifest;
    validateManifest(manifest);
    const leaves = await open(join(directory, "leaves.bin"), "r");
    const levels: FileHandle[] = [];
    try {
      for (let level = 0; level < manifest.depth; level += 1) {
        const handle = await open(
          join(directory, "levels", `${level.toString().padStart(2, "0")}.bin`),
          "r",
        );
        const levelStat = await handle.stat();
        const expectedSize = (manifest.tree_size / 2 ** level) * 32;
        if (levelStat.size !== expectedSize) {
          await handle.close();
          throw new Error(`seed level ${level} length does not match manifest`);
        }
        levels.push(handle);
      }
      const leavesStat = await leaves.stat();
      if (leavesStat.size !== manifest.leaf_count * 32) {
        throw new Error("seed file length does not match manifest");
      }
      const rootStat = await pathStat(
        join(directory, "levels", `${manifest.depth.toString().padStart(2, "0")}.bin`),
      );
      if (rootStat.size !== 32) throw new Error("seed root length does not match manifest");
      const root = new Uint8Array(
        await readFile(
          join(directory, "levels", `${manifest.depth.toString().padStart(2, "0")}.bin`),
        ),
      );
      if (!bytesEqual(root, fromHex(manifest.root))) {
        throw new Error("seed root does not match manifest");
      }
    } catch (error) {
      await leaves.close();
      await Promise.all(levels.map((level) => level.close()));
      throw error;
    }
    return new SeedFileReader(directory, manifest, leaves, levels);
  }

  private async readAt(
    handle: FileHandle,
    index: bigint | number,
    length: number,
  ): Promise<Uint8Array> {
    const normalized = typeof index === "bigint" ? index : BigInt(index);
    if (normalized < 0n || normalized > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("seed index is outside the safe file range");
    }
    const output = new Uint8Array(length);
    const result = await handle.read(output, 0, length, Number(normalized) * length);
    if (result.bytesRead !== length) {
      throw new Error("seed file ended before the requested record");
    }
    return output;
  }

  async readSeed(index: bigint | number): Promise<Uint8Array> {
    const normalized = typeof index === "bigint" ? index : BigInt(index);
    if (normalized >= BigInt(this.manifest.leaf_count)) {
      throw new Error("seed index is outside the manifest");
    }
    return this.readAt(this.leaves, normalized, 32);
  }

  async readCommitment(index: bigint | number): Promise<Uint8Array> {
    return seedCommitment(await this.readSeed(index));
  }

  async readLeafHash(index: bigint | number): Promise<Uint8Array> {
    if (this.levels.length === 0) {
      return chainLeafHash(await this.readCommitment(index));
    }
    return this.readAt(this.levels[0], index, 32);
  }

  async readProof(index: bigint | number, depth = this.manifest.depth): Promise<MerkleProof> {
    const normalized = typeof index === "bigint" ? index : BigInt(index);
    if (
      normalized >= BigInt(this.manifest.leaf_count) ||
      !Number.isInteger(depth) ||
      depth < 0 ||
      depth > this.manifest.depth
    ) {
      throw new Error("proof index or depth is outside the manifest");
    }
    const proof: MerkleProof = [];
    let nodeIndex = normalized;
    for (let level = 0; level < depth; level += 1) {
      proof.push(await this.readAt(this.levels[level], nodeIndex ^ 1n, 32));
      nodeIndex >>= 1n;
    }
    while (proof.length < 24) {
      proof.push(new Uint8Array(32));
    }
    if (
      !verifyMerkleProof(
        await this.readCommitment(normalized),
        proof,
        depth,
        normalized,
        fromHex(this.manifest.root),
      )
    ) {
      throw new Error("seed proof does not match manifest root");
    }
    return proof;
  }

  async readManifestProof(input: {
    seed: Uint8Array;
    proof: MerkleProof;
    depth: number;
    leafIndex: number;
  }): Promise<{ seed: string; commitment: string; proof: string[]; root: string }> {
    if (
      !verifyMerkleProof(
        seedCommitment(input.seed),
        input.proof,
        input.depth,
        input.leafIndex,
        fromHex(this.manifest.root),
      )
    ) {
      throw new Error("manifest proof verification failed");
    }
    return {
      seed: toHex(input.seed),
      commitment: toHex(seedCommitment(input.seed)),
      proof: input.proof.map(toHex),
      root: this.manifest.root,
    };
  }

  async verifySeed(index: bigint | number, expectedSeed?: Uint8Array): Promise<boolean> {
    const seed = await this.readSeed(index);
    return expectedSeed === undefined || bytesEqual(seed, expectedSeed);
  }

  async close(): Promise<void> {
    await this.leaves.close();
    await Promise.all(this.levels.map((level) => level.close()));
  }
}

export async function readSeedManifest(directory: string): Promise<SeedManifest> {
  const manifest = JSON.parse(
    await readFile(join(directory, "manifest.json"), "utf8"),
  ) as SeedManifest;
  validateManifest(manifest);
  return manifest;
}

export function manifestLeafCommitment(seed: Uint8Array): string {
  return toHex(seedCommitment(seed));
}

export function manifestHash(value: string): Uint8Array {
  return fromHex(value);
}
