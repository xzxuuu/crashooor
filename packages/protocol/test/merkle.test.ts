import { describe, expect, test } from "bun:test";
import {
  buildMerkleLevelsFromCommitments,
  type MerkleProof,
  merklePathBits,
  merkleRootFromLevels,
  padProof,
  proofFromLevels,
  verifyMerkleProof,
} from "../src";

function commitments(count: number): Uint8Array[] {
  return Array.from({ length: count }, (_, index) => new Uint8Array(32).fill(index + 1));
}

describe("Merkle commitments", () => {
  test("builds and verifies every path in a padded tree", () => {
    const leaves = commitments(5);
    const levels = buildMerkleLevelsFromCommitments(leaves);
    const root = merkleRootFromLevels(levels);
    for (let index = 0; index < leaves.length; index += 1) {
      const proof = proofFromLevels(levels, index, 3);
      expect(merklePathBits(index, 3)).toBe(index);
      expect(verifyMerkleProof(leaves[index], proof, 3, index, root)).toBe(true);
      const tampered = new Uint8Array(leaves[index]);
      tampered[0] ^= 1;
      expect(verifyMerkleProof(tampered, proof, 3, index, root)).toBe(false);
    }
  });

  test("uses a twenty-four-level proof shape for the production batch", () => {
    const proof = padProof([], 24);
    expect(proof).toHaveLength(24);
    expect(proof.every((node) => node.length === 32)).toBe(true);
  });

  test("rejects a proof with the wrong depth", () => {
    const leaves = commitments(4);
    const levels = buildMerkleLevelsFromCommitments(leaves);
    const proof: MerkleProof = proofFromLevels(levels, 1, 2);
    expect(
      verifyMerkleProof(leaves[1], proof.slice(0, 1), 2, 1, merkleRootFromLevels(levels)),
    ).toBe(false);
  });
});
