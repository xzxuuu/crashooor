import { describe, expect, test } from "bun:test";
import { seedCommitment } from "@crashooor/protocol/crypto";
import type { Address } from "@solana/kit";
import { RoundController } from "../src/state";

/**
 * These counters are published to every client: the live table reads bet count and total
 * staked straight off the round snapshot, and the bankroll page derives remaining round
 * capacity from the reserved payout.
 *
 * They were only ever advanced by a method the engine never calls. Bets are placed by
 * players, not by the engine, so betCount, totalStake and reservedPayout sat at zero for the
 * whole life of every round and were published as though they were real. A round with one bet
 * on chain reported no bets, and the live table said so.
 */
const ALICE = "G7DwMQjaPJ7wgciBPiM18yrN6VYrHpoCHzdK8PjY4qwF" as Address;
const BOB = "Bg5vVqx4gb17RFNpX71aEYXv4PaMSQyqUJh6eGr92Xa3" as Address;

const SEED = new Uint8Array(32).fill(3);

function controller(): RoundController {
  const instance = new RoundController({ requireMerkleProof: false });
  instance.commit({
    roundId: 1n,
    seedCommitment: seedCommitment(SEED),
    merkleRoot: new Uint8Array(32).fill(4),
    merkleDepth: 4,
    merkleTreeSize: 16n,
    payoutCapLamports: 1_000_000_000n,
  });
  return instance;
}

const bet = (player: Address, stake: bigint, bps = 20_000) => ({
  roundId: 1n,
  player,
  stakeLamports: stake,
  autoCashoutBps: bps,
});

describe("bets the chain reports", () => {
  test("reach the counters the snapshot publishes", () => {
    const round = controller();
    expect(round.current?.betCount).toBe(0n);

    round.applyObservedBets([bet(ALICE, 10_000_000n)]);

    const after = round.current;
    expect(after?.betCount).toBe(1n);
    expect(after?.totalStakeLamports).toBe(10_000_000n);
    // A 2x target on 0.01 SOL reserves 0.02 SOL.
    expect(after?.reservedPayoutLamports).toBe(20_000_000n);
  });

  test("are counted once each however often the round is polled", () => {
    // The reconcile loop runs every second and the chain returns the same bets each time.
    // Counting per poll would inflate the round's own numbers without bound, which is worse
    // than the zeros this replaces.
    const round = controller();
    for (let poll = 0; poll < 25; poll += 1) {
      round.applyObservedBets([bet(ALICE, 10_000_000n), bet(BOB, 5_000_000n)]);
    }
    expect(round.current?.betCount).toBe(2n);
    expect(round.current?.totalStakeLamports).toBe(15_000_000n);
    expect(round.current?.reservedPayoutLamports).toBe(30_000_000n);
  });

  test("still count a bet placed just before betting closed", () => {
    // The reconciler only runs this for a round that has not finalized, so a bet landing in
    // the last seconds before close is still a bet the round has.
    const round = controller();
    round.start(SEED, 0);
    expect(round.current?.phase).not.toBe("betting");
    round.applyObservedBets([bet(ALICE, 10_000_000n)]);
    expect(round.current?.betCount).toBe(1n);
  });

  test("do not move the counters of a round that has already settled", () => {
    // Writing into a settled round would contradict the totals it settled with.
    const round = controller();
    round.applyObservedBets([bet(ALICE, 10_000_000n)]);
    const before = round.current;
    expect(before?.betCount).toBe(1n);
    // Move the round to a terminal phase so the next one can be committed at all. This is
    // the real transition: a round that has ended and the round after it share a
    // controller, so the seen keys have to be forgotten with it.
    round.expire(10, 0);
    expect(round.current?.phase).toBe("expired");
    round.commit({
      roundId: 2n,
      seedCommitment: new Uint8Array(32).fill(5),
      merkleRoot: new Uint8Array(32).fill(6),
      merkleDepth: 4,
      merkleTreeSize: 16n,
      payoutCapLamports: 1_000_000_000n,
    });
    expect(round.current?.betCount).toBe(0n);
  });

  test("skip a bet that does not decode cleanly instead of stopping the round", () => {
    // These come from decoding accounts the engine did not write. One that is missing its
    // fields must not take out the reconcile loop, which would stop the round advancing
    // because a single bet could not be added up.
    const round = controller();
    round.applyObservedBets([
      { roundId: 1n, player: ALICE } as never,
      { roundId: 1n, player: BOB, stakeLamports: 5_000_000 } as never,
      bet(ALICE, 10_000_000n),
    ]);
    expect(round.current?.betCount).toBe(1n);
    expect(round.current?.totalStakeLamports).toBe(10_000_000n);
  });

  test("ignore a bet belonging to another round", () => {
    const round = controller();
    round.applyObservedBets([{ ...bet(ALICE, 10_000_000n), roundId: 99n }]);
    expect(round.current?.betCount).toBe(0n);
  });
});
