import { describe, expect, test } from "bun:test";
import {
  buildMerkleLevelsFromCommitments,
  merkleRootFromLevels,
  proofFromLevels,
  seedCommitment,
} from "@crashooor/protocol";
import { createEngineRuntime, RoundController } from "../src";

const root = new Uint8Array(32).fill(4);
const seed = new Uint8Array(32).fill(5);
const commitment = seedCommitment(seed);

describe("round controller", () => {
  test("projects commitment, outcome, ticks, and phases", () => {
    const controller = new RoundController({
      requireMerkleProof: false,
      now: () => 1_000,
      outcome: () => ({
        outcomeU: 1n,
        crashBps: 12_000n,
        instantCrash: false,
        crashTimeMillis: 250n,
      }),
    });
    controller.commit({
      roundId: 3n,
      seedCommitment: commitment,
      merkleRoot: root,
      merkleDepth: 24,
      merkleTreeSize: 16_777_216n,
      payoutCapLamports: 100n,
    });
    controller.applyBet({ roundId: 3n, stakeLamports: 10n, autoCashoutBps: 20_000n });
    const start = controller.start(seed, 1_000);
    if (!start) throw new Error("expected a running round");
    expect(controller.snapshotRound().crashBps).toBeNull();
    expect(controller.snapshotData().crash_bps).toBeNull();
    expect(start.tick).toBe(0);
    expect(start.shouldFinalize).toBe(false);
    expect(start.finalizationRequired).toBe(false);
    expect(() =>
      controller.confirmFinalizedFromChain({
        roundId: 3n,
        instruction: "finalize_round",
        status: "finalized",
        signature: "early",
      }),
    ).toThrow("not requested");
    expect(() => controller.requestFinalization(1_100)).toThrow("elapsed");
    const later = controller.tick(1_250);
    if (!later) throw new Error("expected a running tick");
    expect(later.shouldFinalize).toBe(true);
    expect(later.finalizationRequired).toBe(true);
    expect(controller.snapshotRound().phase).toBe("running");
    const requested = controller.requestFinalization(1_251);
    expect(requested?.phase).toBe("awaiting_finalization");
    expect(requested?.finalizationRequested).toBe(true);
    expect(controller.requestFinalization(1_252)).toBeNull();
    expect(controller.snapshotRound().crashBps).toBeNull();
    expect(controller.snapshotData().crash_bps).toBeNull();
    expect(() =>
      controller.confirmFinalizedFromChain({
        roundId: 3n,
        instruction: "finalize_round",
        status: "finalized",
        signature: "sig",
        observedAtMs: 1_252,
      }),
    ).not.toThrow();
    expect(controller.snapshotRound().phase).toBe("finalized");
    expect(controller.snapshotData().finalization_required).toBe(false);
    expect(() => controller.applyRefund(10n, 20n)).toThrow("refund");
    expect(controller.snapshotRound().crashBps).toBe(12_000n);
    expect(controller.snapshotData().crash_time_millis).toBe("250");
    expect(() => controller.settle()).toThrow("terminal");
    controller.applySettlement({
      grossPayoutLamports: 5n,
      stakeLamports: 10n,
      reservedPayoutLamports: 20n,
    });
    expect(controller.snapshotRound().actualPayoutLamports).toBe(5n);
    expect(controller.bankrollProjection.reservedPayoutLamports).toBe(0n);
    expect(controller.settle().phase).toBe("settled");
  });

  test("settles a round that was finalized without any bet", () => {
    const controller = new RoundController({
      requireMerkleProof: false,
      now: () => 1_000,
      outcome: () => ({
        outcomeU: 1n,
        crashBps: 12_000n,
        instantCrash: false,
        crashTimeMillis: 250n,
      }),
    });
    controller.commit({
      roundId: 7n,
      seedCommitment: commitment,
      merkleRoot: root,
      merkleDepth: 24,
      merkleTreeSize: 16_777_216n,
      payoutCapLamports: 100n,
    });
    const start = controller.start(seed, 1_000);
    if (!start) throw new Error("expected a running round");
    controller.requestFinalization(1_300);
    controller.confirmFinalizedFromChain({
      roundId: 7n,
      instruction: "finalize_round",
      status: "finalized",
      signature: "sig",
      observedAtMs: 1_300,
    });
    const finalized = controller.snapshotRound();
    expect(finalized.phase).toBe("finalized");
    expect(finalized.betCount).toBe(0n);
    expect(finalized.settledBets).toBe(0n);
    expect(finalized.refundedBets).toBe(0n);
    expect(controller.bankrollProjection.reservedPayoutLamports).toBe(0n);
    expect(controller.settle().phase).toBe("settled");
  });

  test("reserves maximum payout and rejects cap overflow", () => {
    const controller = new RoundController({ requireMerkleProof: false });
    controller.commit({
      roundId: 1n,
      seedCommitment: root,
      merkleRoot: root,
      merkleDepth: 1,
      merkleTreeSize: 2n,
      payoutCapLamports: 30n,
    });
    controller.applyBet({ roundId: 1n, stakeLamports: 10n, autoCashoutBps: 20_000n });
    expect(() =>
      controller.applyBet({ roundId: 1n, stakeLamports: 6n, autoCashoutBps: 20_000n }),
    ).toThrow("cap");
    expect(() =>
      controller.applyBet({ roundId: 1n, stakeLamports: -1n, autoCashoutBps: 20_000n }),
    ).toThrow("stake");
    expect(() =>
      controller.applyBet({ roundId: 1n, stakeLamports: 1n, autoCashoutBps: 0n }),
    ).toThrow("cashout");
  });

  test("rejects a seed that does not match the commitment", () => {
    const controller = new RoundController({ requireMerkleProof: false });
    controller.commit({
      roundId: 1n,
      seedCommitment: commitment,
      merkleRoot: root,
      merkleDepth: 24,
      merkleTreeSize: 16_777_216n,
      payoutCapLamports: 1n,
    });
    expect(() => controller.start(root, 1)).toThrow("commitment");
  });

  test("keeps idle ticks safe and validates an optional Merkle proof", () => {
    const controller = new RoundController({ requireMerkleProof: false });
    expect(controller.tick()).toBeNull();
    const leaves = [
      new Uint8Array(32).fill(1),
      new Uint8Array(32).fill(2),
      new Uint8Array(32).fill(3),
      new Uint8Array(32).fill(4),
    ];
    const levels = buildMerkleLevelsFromCommitments(leaves);
    const root = merkleRootFromLevels(levels);
    const proof = proofFromLevels(levels, 2, 2);
    expect(() =>
      controller.commit({
        roundId: 1n,
        seedCommitment: leaves[2],
        merkleRoot: root,
        merkleDepth: 2,
        merkleTreeSize: 4n,
        payoutCapLamports: 1n,
        merkleProof: proof,
        merkleLeafIndex: 2,
      }),
    ).not.toThrow();
    const invalidController = new RoundController({ requireMerkleProof: false });
    expect(() =>
      invalidController.commit({
        roundId: 2n,
        seedCommitment: leaves[2],
        merkleRoot: new Uint8Array(32).fill(9),
        merkleDepth: 2,
        merkleTreeSize: 4n,
        payoutCapLamports: 1n,
        merkleProof: proof,
        merkleLeafIndex: 2,
      }),
    ).toThrow("root");
  });

  test("enforces expiration deadlines and only refunds expired rounds", () => {
    const controller = new RoundController({ requireMerkleProof: false, now: () => 1_000 });
    controller.commit({
      roundId: 4n,
      seedCommitment: commitment,
      merkleRoot: root,
      merkleDepth: 24,
      merkleTreeSize: 16_777_216n,
      payoutCapLamports: 100n,
      expirationDeadlineMs: 2_000,
    });
    controller.applyBet({ roundId: 4n, stakeLamports: 10n, autoCashoutBps: 20_000n });
    expect(() => controller.expire(1_999)).toThrow("deadline");
    expect(controller.expire(2_000).phase).toBe("expired");
    controller.applyRefund(10n, 20n);
    expect(controller.snapshotRound().refundedBets).toBe(1n);
    expect(() => controller.expire(2_001)).toThrow("phase");
  });
  test("requires an authenticated Merkle proof by default", () => {
    const controller = new RoundController();
    expect(() =>
      controller.commit({
        roundId: 1n,
        seedCommitment: commitment,
        merkleRoot: root,
        merkleDepth: 1,
        merkleTreeSize: 2n,
        payoutCapLamports: 1n,
      }),
    ).toThrow("Merkle proof");
  });

  test("does not mutate caller-owned commitment bytes", () => {
    const controller = new RoundController({ requireMerkleProof: false });
    const commitment = new Uint8Array(32).fill(1);
    const snapshot = controller.commit({
      roundId: 1n,
      seedCommitment: commitment,
      merkleRoot: root,
      merkleDepth: 1,
      merkleTreeSize: 2n,
      payoutCapLamports: 1n,
    });
    commitment[0] = 9;
    expect(snapshot.seedCommitment[0]).toBe(1);
  });
});

describe("bankroll observation", () => {
  test("reports no vault until a chain read actually supplies one", () => {
    // The projection starts at zero and zero is a real balance, so nothing in the
    // numbers themselves can say whether they were read or assumed. A fresh engine
    // that published them anyway claimed an emptied house, and the web app renders
    // null as an em dash precisely so that case is visible.
    const controller = new RoundController({ requireMerkleProof: false, now: () => 1_000 });
    const projection = controller.bankrollProjection;
    expect(projection.vaultObserved).toBe(false);
    expect(projection.supplyObserved).toBe(false);
  });

  test("records the vault as observed once a read supplies it", () => {
    const controller = new RoundController({ requireMerkleProof: false, now: () => 1_000 });
    controller.applyBankroll({ vaultLamports: 18_490_650_240n, vaultObserved: true });
    expect(controller.bankrollProjection.vaultObserved).toBe(true);
    expect(controller.bankrollProjection.vaultLamports).toBe(18_490_650_240n);
    // The supply was not part of that read, so it must stay unobserved rather than
    // inherit the vault's freshness.
    expect(controller.bankrollProjection.supplyObserved).toBe(false);
  });

  test("a read that fails leaves an earlier observation standing", () => {
    // A later failed poll must not wipe a number that was genuinely observed, and
    // must not claim a fresh one either.
    const controller = new RoundController({ requireMerkleProof: false, now: () => 1_000 });
    controller.applyBankroll({ vaultLamports: 7n, vaultObserved: true });
    controller.applyBankroll({ vaultObserved: false });
    expect(controller.bankrollProjection.vaultLamports).toBe(7n);
    expect(controller.bankrollProjection.vaultObserved).toBe(false);
  });
});

describe("finalization evidence", () => {
  function roundInRunning() {
    const runtime = createEngineRuntime({ now: () => 1_000 });
    // A real leaf and proof, so the round is committed and started the same way a
    // chain round is rather than through a shortcut only this test would take.
    const levels = buildMerkleLevelsFromCommitments([commitment]);
    runtime.commitRound({
      roundId: 1n,
      seedCommitment: commitment,
      merkleRoot: merkleRootFromLevels(levels),
      merkleDepth: 0,
      merkleTreeSize: 1n,
      payoutCapLamports: 0n,
      merkleProof: [],
      merkleLeafIndex: 0n,
    });
    runtime.startRound(seed, 0);
    // The chain can only confirm a finalization the round actually asked for, and a
    // round only asks once its crash time has passed.
    runtime.requestFinalization(10_000_000);
    return runtime;
  }

  test("rejects an observation whose signature is absent rather than throwing", () => {
    // A relayer job that never recorded a signature carries undefined, which used to
    // sail past a null check and then throw on observation.signature.length, once per
    // poll, for as long as the round stayed in that state.
    const runtime = roundInRunning();
    expect(() =>
      runtime.confirmFinalizedFromChain({
        roundId: 1n,
        instruction: "finalize_round",
        status: "finalized",
        signature: undefined as unknown as string,
      }),
    ).toThrow("invalid finalization observation");
  });

  test("rejects an empty signature", () => {
    const runtime = roundInRunning();
    expect(() =>
      runtime.confirmFinalizedFromChain({
        roundId: 1n,
        instruction: "finalize_round",
        status: "finalized",
        signature: "",
      }),
    ).toThrow("invalid finalization observation");
  });

  test("accepts a real signature", () => {
    const runtime = roundInRunning();
    const round = runtime.confirmFinalizedFromChain({
      roundId: 1n,
      instruction: "finalize_round",
      status: "finalized",
      signature: "5".repeat(88),
    });
    expect(round.phase).toBe("finalized");
  });
});
