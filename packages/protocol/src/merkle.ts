import { MAX_MERKLE_DEPTH, MERKLE_LEAF_PREFIX, MERKLE_NODE_PREFIX } from "./constants";
import { chainLeafHash, hashPair } from "./crypto";

export type MerkleProof = Uint8Array[];
export type MerkleLevels = Uint8Array[][];

export const EMPTY_LEAF_HASH = chainLeafHash(new Uint8Array(32));

export function merkleTreeInfo(leafCount: bigint | number): { depth: number; treeSize: bigint } {
  const count = typeof leafCount === "bigint" ? leafCount : BigInt(leafCount);
  if (count <= 0n || count > 1n << BigInt(MAX_MERKLE_DEPTH)) {
    throw new Error("leaf count is outside the supported Merkle range");
  }
  let treeSize = 1n;
  let depth = 0;
  while (treeSize < count) {
    treeSize <<= 1n;
    depth += 1;
  }
  return { depth, treeSize };
}

function normalizeDepth(depth: number): number {
  if (!Number.isInteger(depth) || depth < 0 || depth > MAX_MERKLE_DEPTH) {
    throw new Error("invalid Merkle depth");
  }
  return depth;
}

export function buildMerkleLevels(
  leafHashes: readonly Uint8Array[],
  requestedDepth?: number,
): MerkleLevels {
  if (leafHashes.length === 0) {
    throw new Error("at least one leaf is required");
  }
  const info = merkleTreeInfo(leafHashes.length);
  const depth = requestedDepth === undefined ? info.depth : normalizeDepth(requestedDepth);
  if (BigInt(depth) < BigInt(info.treeSize.toString(2).length - 1)) {
    throw new Error("depth is smaller than the padded tree");
  }
  const levels: MerkleLevels = [[]];
  const first = levels[0];
  for (const leaf of leafHashes) {
    if (leaf.length !== 32) {
      throw new Error("Merkle leaves must be 32 bytes");
    }
    first.push(new Uint8Array(leaf));
  }
  while (first.length < 1 << depth) {
    first.push(new Uint8Array(EMPTY_LEAF_HASH));
  }
  let current = first;
  for (let level = 0; level < depth; level += 1) {
    const next: Uint8Array[] = [];
    for (let index = 0; index < current.length; index += 2) {
      next.push(hashPair(current[index], current[index + 1]));
    }
    levels.push(next);
    current = next;
  }
  return levels;
}

export function buildMerkleLevelsFromCommitments(commitments: readonly Uint8Array[]): MerkleLevels {
  return buildMerkleLevels(commitments.map((commitment) => chainLeafHash(commitment)));
}

export function merkleRootFromLevels(levels: MerkleLevels): Uint8Array {
  if (levels.length === 0 || levels[levels.length - 1].length !== 1) {
    throw new Error("Merkle levels do not contain a root");
  }
  return new Uint8Array(levels[levels.length - 1][0]);
}

export function merkleRootFromCommitments(commitments: readonly Uint8Array[]): Uint8Array {
  return merkleRootFromLevels(buildMerkleLevelsFromCommitments(commitments));
}

export function merklePathBits(leafIndex: bigint | number, depth: number): number {
  const normalizedDepth = normalizeDepth(depth);
  const index = typeof leafIndex === "bigint" ? leafIndex : BigInt(leafIndex);
  if (index < 0n || index >= 1n << BigInt(normalizedDepth)) {
    throw new Error("leaf index is outside the tree");
  }
  if (normalizedDepth === 0) {
    return 0;
  }
  return Number(index & ((1n << BigInt(normalizedDepth)) - 1n));
}

export function proofFromLevels(
  levels: MerkleLevels,
  leafIndex: number,
  depth: number,
): MerkleProof {
  const normalizedDepth = normalizeDepth(depth);
  if (levels.length !== normalizedDepth + 1) {
    throw new Error("Merkle level count does not match depth");
  }
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= levels[0].length) {
    throw new Error("leaf index is outside the level");
  }
  const proof: MerkleProof = [];
  let index = leafIndex;
  for (let level = 0; level < normalizedDepth; level += 1) {
    proof.push(new Uint8Array(levels[level][index ^ 1]));
    index >>= 1;
  }
  return proof;
}

export function padProof(proof: MerkleProof, depth = MAX_MERKLE_DEPTH): Uint8Array[] {
  const normalizedDepth = normalizeDepth(depth);
  if (proof.length > normalizedDepth) {
    throw new Error("proof is longer than the committed depth");
  }
  const output: Uint8Array[] = [];
  for (const sibling of proof) {
    if (sibling.length !== 32) {
      throw new Error("proof siblings must be 32 bytes");
    }
    output.push(new Uint8Array(sibling));
  }
  while (output.length < MAX_MERKLE_DEPTH) {
    output.push(new Uint8Array(32));
  }
  return output;
}

export function verifyMerkleProof(
  commitment: Uint8Array,
  proof: MerkleProof,
  depth: number,
  leafIndex: bigint | number,
  expectedRoot: Uint8Array,
): boolean {
  const normalizedDepth = normalizeDepth(depth);
  if (proof.length < normalizedDepth) {
    return false;
  }
  const index = typeof leafIndex === "bigint" ? leafIndex : BigInt(leafIndex);
  if (index < 0n || index >= 1n << BigInt(normalizedDepth)) {
    return false;
  }
  let computed = chainLeafHash(commitment);
  for (let level = 0; level < normalizedDepth; level += 1) {
    const sibling = proof[level];
    if (sibling.length !== 32) {
      return false;
    }
    computed =
      ((index >> BigInt(level)) & 1n) === 0n
        ? hashPair(computed, sibling)
        : hashPair(sibling, computed);
  }
  return (
    computed.length === expectedRoot.length &&
    computed.every((value, i) => value === expectedRoot[i])
  );
}

export function merkleNode(left: Uint8Array, right: Uint8Array): Uint8Array {
  return hashPair(left, right);
}

export function merkleLeaf(commitment: Uint8Array): Uint8Array {
  return chainLeafHash(commitment);
}

export const MERKLE_PREFIXES = {
  leaf: MERKLE_LEAF_PREFIX,
  node: MERKLE_NODE_PREFIX,
} as const;
