import { describe, expect, test } from "bun:test";
import type { DecodedGameRound, DecodedHouseBankroll, DecodedUserBet } from "@crashooor/chain";
import { chainLeafHash, seedCommitment } from "@crashooor/protocol/crypto";
import type { Address } from "@solana/kit";
import {
  type ChainView,
  createSeedCandidateSource,
  EngineChainObserver,
  isThrottleError,
  materializeIntent,
  planRelaySteps,
  type RelayIntent,
  type SeedCandidate,
} from "../src/observer";
import { ChainReconciler } from "../src/reconciler";

const PLAYER_A = "C8cGhS5iox7HAGMQFjcw4zMeD8xY1w7Us3qKh9rGkief";
const PLAYER_B = "BZn6YL4Xc3ES82KfwnuRic1F1AyZQNHHFWcnpoEMuK95";

function house(overrides: Partial<DecodedHouseBankroll> = {}): DecodedHouseBankroll {
  return {
    version: 1,
    bump: 254,
    vaultBump: 255,
    mintBump: 255,
    authority: "CAsUb3Wt8Hxm1mnzuTkzH7M1KPmtJheEHYB7oGJkvJUo" as Address,
    minRoundDurationSeconds: 30n,
    finalizationTimeoutSeconds: 90n,
    activeRoundId: 0n,
    hasActiveRound: true,
    nextRoundId: 1n,
    processing: false,
    batchInitialized: true,
    batchRoot: new Uint8Array(32).fill(9),
    batchStartIndex: 0n,
    batchNextIndex: 0n,
    batchEndIndex: 2n,
    batchDepth: 1,
    batchTreeSize: 2n,
    batchLeafCount: 2n,
    lockedSol: 0n,
    reservedPayout: 0n,
    totalDeposited: 0n,
    totalWithdrawn: 0n,
    totalStake: 0n,
    totalPayout: 0n,
    totalRefunded: 0n,
    housePnl: 0n,
    ...overrides,
  } as DecodedHouseBankroll;
}

function round(overrides: Partial<DecodedGameRound> = {}): DecodedGameRound {
  return {
    version: 1,
    bump: 255,
    roundId: 0n,
    state: "Betting",
    authority: "CAsUb3Wt8Hxm1mnzuTkzH7M1KPmtJheEHYB7oGJkvJUo" as Address,
    seedCommitment: new Uint8Array(32).fill(1),
    merkleRoot: new Uint8Array(32).fill(9),
    merkleLeafIndex: 0n,
    merkleDepth: 1,
    merkleTreeSize: 2n,
    merkleSiblings: [new Uint8Array(32).fill(2), new Uint8Array(32).fill(0)],
    merklePathBits: 0,
    bettingStartsAt: 1_000n,
    bettingEndsAt: 2_000n,
    minFinalizeAt: 2_000n,
    finalizationDeadline: 3_000n,
    vaultSnapshotLamports: 10_000_000_000n,
    payoutCapLamports: 1_000_000_000n,
    totalStake: 0n,
    reservedPayout: 0n,
    actualPayout: 0n,
    housePnl: 0n,
    betCount: 0n,
    settledBets: 0n,
    refundedBets: 0n,
    seed: new Uint8Array(32),
    outcomeU: 0n,
    crashBps: 0,
    instantCrash: false,
    crashTimeMillis: 0n,
    finalizedAt: 0n,
    ...overrides,
  } as DecodedGameRound;
}

function bet(overrides: Partial<DecodedUserBet> = {}): DecodedUserBet {
  return {
    version: 1,
    bump: 255,
    roundId: 0n,
    player: PLAYER_A as Address,
    stakeLamports: 1_000_000n,
    autoCashoutBps: 20_000,
    maxPayoutLamports: 2_000_000n,
    status: "Pending",
    settledAt: 0n,
    ...overrides,
  } as DecodedUserBet;
}

function view(overrides: Partial<ChainView> = {}): ChainView {
  return {
    house: house(),
    round: round(),
    bets: [],
    unixSeconds: 1_500,
    ...overrides,
  };
}

function seedFor(roundState: DecodedGameRound, startIndex = 0n): SeedCandidate {
  const preimage = new Uint8Array(32).fill(5);
  return {
    startIndex,
    leafCount: 2n,
    depth: 1,
    root: roundState.merkleRoot,
    // A round stores sha256(seed) as its seed commitment. The merkle leaf hash is
    // what the chain wraps that commitment in, and it is a different value.
    commitment: seedCommitment(preimage),
    preimage,
    proof: [new Uint8Array(32).fill(2)],
    bettingDurationSeconds: 30n,
  };
}

describe("chain observer planning", () => {
  test("plans nothing until the house is readable", () => {
    expect(planRelaySteps({ house: null, round: null, bets: [], unixSeconds: 9_000 })).toEqual([]);
  });

  test("initializes the seed batch before anything else", () => {
    const steps = planRelaySteps(view({ house: house({ batchInitialized: false }), round: null }));
    expect(steps.map((step) => step.kind)).toEqual(["initialize_seed_batch"]);
  });

  test("closes betting only once the window elapsed", () => {
    expect(planRelaySteps(view({ unixSeconds: 1_999 }))).toEqual([]);
    const steps = planRelaySteps(view({ unixSeconds: 2_000 }));
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ kind: "close_betting", roundId: 0n, player: null });
  });

  test("expires and refunds once the finalization deadline passes", () => {
    const steps = planRelaySteps(
      view({
        unixSeconds: 3_000,
        bets: [bet(), bet({ player: PLAYER_B as Address, status: "Refunded" })],
      }),
    );
    expect(steps.map((step) => [step.kind, step.player])).toEqual([
      ["expire_round", null],
      ["refund_expired_round", PLAYER_A],
    ]);
  });

  test("requests a reveal for an awaiting round and expires it past the deadline", () => {
    const awaiting = view({ round: round({ state: "AwaitingFinalization" }), unixSeconds: 2_000 });
    expect(planRelaySteps(awaiting).map((step) => step.kind)).toEqual(["finalize_round"]);
    const late = view({ round: round({ state: "AwaitingFinalization" }), unixSeconds: 3_000 });
    expect(planRelaySteps(late).map((step) => step.kind)).toEqual(["expire_round"]);
  });

  test("settles every open bet and then completes the round", () => {
    const finalized = view({
      round: round({ state: "Finalized", betCount: 2n }),
      bets: [
        bet(),
        bet({ player: PLAYER_B as Address }),
        bet({ player: PLAYER_B as Address, status: "Paid" }),
      ],
      unixSeconds: 2_500,
    });
    const steps = planRelaySteps(finalized);
    expect(steps.map((step) => [step.kind, step.player])).toEqual([
      ["settle_cashout", PLAYER_A],
      ["settle_cashout", PLAYER_B],
    ]);
    // Once every bet is terminal the observer plans nothing more. complete_round
    // would be refused, because the last settle_cashout already released the house's
    // active round and the instruction requires it to still be active.
    const allTerminal = view({
      round: round({ state: "Finalized", betCount: 1n, settledBets: 1n }),
      bets: [bet({ status: "Paid" })],
    });
    expect(planRelaySteps(allTerminal).map((step) => step.kind)).toEqual([]);
  });

  test("does not complete a round that is already completed", () => {
    const completed = view({
      round: round({ state: "Completed", betCount: 1n, settledBets: 1n }),
      bets: [bet({ status: "Lost" })],
    });
    expect(planRelaySteps(completed)).toEqual([]);
  });

  test("commits the next round when the house is idle", () => {
    const idle = view({
      house: house({ hasActiveRound: false, nextRoundId: 7n }),
      round: null,
    });
    expect(planRelaySteps(idle)).toEqual([
      {
        kind: "commit_game_round",
        roundId: 7n,
        player: null,
        reason: "the house has no active round",
      },
    ]);
  });

  test("never completes a finalized round the house already released", () => {
    // complete_round requires the round to still be the house's active round and
    // refuses with ActiveRoundMismatch otherwise. Planning it after the house released
    // the round enqueued an instruction that could only fail, on every poll, paying a
    // fee each time. A released round is simply not this engine's to complete.
    const stranded = view({
      house: house({ hasActiveRound: false }),
      round: round({ state: "Finalized", betCount: 1n, settledBets: 1n }),
      bets: [bet({ status: "Paid" })],
    });
    const kinds = planRelaySteps(stranded).map((step) => step.kind);
    expect(kinds).not.toContain("complete_round");
    expect(kinds).toEqual(["commit_game_round"]);
  });

  test("ignores a round that is not the active one", () => {
    const stale = view({ round: round({ roundId: 4n }), unixSeconds: 9_000 });
    expect(planRelaySteps(stale)).toEqual([]);
  });
});

describe("intent materialization", () => {
  test("builds a seed batch intent from a matching candidate", async () => {
    const target = round();
    const intent = await materializeIntent(
      { kind: "initialize_seed_batch", roundId: null, player: null, reason: "r" },
      view({ house: house({ batchInitialized: false }) }),
      async () => seedFor(target),
    );
    expect(intent).not.toBeNull();
    expect(intent?.payload.root).toBe(Buffer.from(target.merkleRoot).toString("hex"));
    expect(intent?.payload.leafCount).toBe("2");
    expect(intent?.payload.depth).toBe(1);
  });

  test("refuses a seed candidate that does not match the house cursor", async () => {
    const intent = await materializeIntent(
      { kind: "commit_game_round", roundId: 1n, player: null, reason: "r" },
      view({ house: house({ hasActiveRound: false, batchNextIndex: 4n }), round: null }),
      async () => seedFor(round(), 9n),
    );
    expect(intent).toBeNull();
  });

  test("refuses to reveal a seed that does not hash to the commitment", async () => {
    const target = round({ state: "AwaitingFinalization" });
    const candidate = seedFor(target);
    const intent = await materializeIntent(
      { kind: "finalize_round", roundId: 0n, player: null, reason: "r" },
      view({ round: target }),
      async () => ({ ...candidate, preimage: new Uint8Array(32).fill(6) }),
    );
    expect(intent).toBeNull();
  });

  test("reveals the preimage that matches the on chain commitment", async () => {
    const preimage = new Uint8Array(32).fill(5);
    const target = round({
      state: "AwaitingFinalization",
      // The commitment a round stores: sha256 of the seed.
      seedCommitment: seedCommitment(preimage),
    });
    const candidate = seedFor(target);
    const intent = await materializeIntent(
      { kind: "finalize_round", roundId: 0n, player: null, reason: "r" },
      view({ round: target }),
      async () => candidate,
    );
    expect(intent?.payload.seed).toBe(Buffer.from(candidate.preimage).toString("hex"));
    expect(intent?.idempotencyKey).toBe("finalize_round:0");
  });

  test("refuses a reveal checked against the merkle leaf hash instead", async () => {
    // The regression this pins. The reveal was compared with chain_leaf_hash(seed)
    // while the round stores sha256(seed) and the program checks seed_commitment(&seed)
    // == committed_seed_commitment. Hashing twice made the comparison unsatisfiable,
    // so every reveal was refused and every round this engine opened expired instead
    // of revealing a crash point.
    const preimage = new Uint8Array(32).fill(5);
    const target = round({
      state: "AwaitingFinalization",
      seedCommitment: chainLeafHash(preimage),
    });
    const candidate = seedFor(target);
    const reasons: string[] = [];
    const intent = await materializeIntent(
      { kind: "finalize_round", roundId: 0n, player: null, reason: "r" },
      view({ round: target }),
      async () => candidate,
      (reason) => reasons.push(reason),
    );
    expect(intent).toBeNull();
    expect(reasons.join(" ")).toContain("no leaf in the local seed batch matches the seed");
  });

  test("derives stable idempotency keys per round and player", async () => {
    const noSeed = async () => null;
    const settle = await materializeIntent(
      { kind: "settle_cashout", roundId: 12n, player: PLAYER_A, reason: "r" },
      view(),
      noSeed,
    );
    expect(settle?.idempotencyKey).toBe(`settle_cashout:12:${PLAYER_A}`);
    const again = await materializeIntent(
      { kind: "settle_cashout", roundId: 12n, player: PLAYER_A, reason: "r" },
      view(),
      noSeed,
    );
    expect(again?.idempotencyKey).toBe(settle?.idempotencyKey);
  });
});

describe("observer polling", () => {
  test("enqueues each planned intent once", async () => {
    const collected: RelayIntent[] = [];
    const target = round();
    const observer = new EngineChainObserver({
      read: async () => view({ unixSeconds: 2_500, round: target }),
      enqueue: (intent) => {
        collected.push(intent);
      },
      seed: async () => seedFor(target),
    });
    const first = await observer.poll();
    const second = await observer.poll();
    expect(first.map((intent) => intent.action)).toEqual(["close_betting"]);
    expect(second).toEqual([]);
    expect(collected).toHaveLength(1);
  });

  test("keeps polling after a read failure and reports the error", async () => {
    const errors: unknown[] = [];
    const enqueued: string[] = [];
    let attempts = 0;
    let sleeps = 0;
    const observer = new EngineChainObserver({
      read: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("rpc unavailable");
        return view({ unixSeconds: 2_500 });
      },
      enqueue: (intent) => {
        enqueued.push(intent.idempotencyKey);
      },
      onError: (error) => errors.push(error),
      sleep: (_milliseconds, signal) =>
        new Promise<void>((resolve, reject) => {
          sleeps += 1;
          if (sleeps === 1) {
            resolve();
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("observer stopped")), {
            once: true,
          });
        }),
      pollIntervalMs: 100,
    });
    observer.start();
    expect(observer.isRunning).toBe(true);
    while (sleeps < 2) await Bun.sleep(5);
    await observer.stop();
    expect(errors).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(enqueued).toEqual(["close_betting:0"]);
    expect(observer.isRunning).toBe(false);
  });

  test("rejects an invalid poll interval", () => {
    expect(
      () =>
        new EngineChainObserver({
          read: async () => view(),
          enqueue: () => undefined,
          pollIntervalMs: 10,
        }),
    ).toThrow(/poll interval/);
  });
});

describe("seed candidate source", () => {
  const preimage = new Uint8Array(32).fill(5);
  const commitment = chainLeafHash(preimage);
  const root = new Uint8Array(32).fill(9);

  function source(overrides: Partial<Parameters<typeof createSeedCandidateSource>[0]> = {}) {
    return createSeedCandidateSource({
      readCommitment: async () => commitment,
      readSeed: async () => preimage,
      readProof: async () => [new Uint8Array(32).fill(2)],
      readRoot: async () => root,
      leafCount: 2n,
      depth: 1,
      startIndex: 0n,
      bettingDurationSeconds: 30n,
      ...overrides,
    });
  }

  test("builds a candidate for the house cursor", async () => {
    const candidate = await source()(house(), null);
    expect(candidate).not.toBeNull();
    expect(candidate?.commitment).toEqual(commitment);
    expect(candidate?.preimage).toEqual(preimage);
    expect(candidate?.leafCount).toBe(2n);
  });

  test("refuses a cursor outside the manifest range", async () => {
    const candidate = await source()(house({ batchNextIndex: 9n }), null);
    expect(candidate).toBeNull();
  });

  test("refuses a reveal whose commitment is not the manifest leaf", async () => {
    const awaiting = round({
      state: "AwaitingFinalization",
      seedCommitment: new Uint8Array(32).fill(3),
    });
    const candidate = await source()(house({ batchNextIndex: 0n }), awaiting);
    expect(candidate).toBeNull();
  });

  test("recovers the leaf by commitment when a restart left the index misaligned", async () => {
    // Leaf alignment is per process state. An engine that starts fresh partway through
    // a batch reads the wrong leaf for a round the previous instance committed, and
    // before this the reveal was simply refused: the round could then only expire, and
    // the house sat blocked behind a seed that was in the batch the whole time. The
    // round's own commitment is enough to find the right leaf, because the commitment
    // was made before betting opened and cannot be chosen after the fact.
    const leafPreimage = (offset: number) => new Uint8Array(32).fill(offset + 1);
    const leafCommitment = (offset: number) => chainLeafHash(leafPreimage(offset));

    const committing = house({
      hasActiveRound: true,
      activeRoundId: 6n,
      nextRoundId: 7n,
      batchStartIndex: 0n,
      batchNextIndex: 3n,
      batchEndIndex: 4n,
    });
    // The chain says this round consumed leaf 6, which is outside a four leaf batch, so
    // the index path cannot be trusted here at all.
    const awaiting = round({
      roundId: 6n,
      state: "AwaitingFinalization",
      merkleLeafIndex: 6n,
      seedCommitment: leafCommitment(1),
    });

    const candidate = await createSeedCandidateSource({
      readCommitment: async (index) => leafCommitment(Number(index)),
      readSeed: async (index) => leafPreimage(Number(index)),
      readProof: async () => [new Uint8Array(32).fill(2)],
      readRoot: async () => root,
      leafCount: 4n,
      depth: 1,
      startIndex: 0n,
      bettingDurationSeconds: 30n,
    })(committing, awaiting);

    expect(candidate).not.toBeNull();
    expect(candidate?.commitment).toEqual(leafCommitment(1));
    expect(candidate?.preimage).toEqual(leafPreimage(1));
  });

  test("reads the round's own leaf when finalizing, not the cursor's", async () => {
    // A round is committed at index N and the cursor moves to N+1, so finalizing it
    // has to go back to the leaf that round consumed. Reading the cursor instead
    // returns the neighbouring leaf, the commitment check fails, the reveal is
    // refused, and the round expires without ever revealing a crash point.
    const askedFor: number[] = [];
    const committing = house({
      hasActiveRound: true,
      activeRoundId: 15n,
      nextRoundId: 16n,
      batchStartIndex: 14n,
      batchNextIndex: 16n,
      batchEndIndex: 78n,
    });
    const awaiting = round({
      roundId: 15n,
      state: "AwaitingFinalization",
      merkleLeafIndex: 1n,
      // The leaf this round committed, which is what the reveal is checked against.
      seedCommitment: chainLeafHash(preimage),
    });
    const candidate = await createSeedCandidateSource({
      readCommitment: async (index) => {
        askedFor.push(Number(index));
        return commitment;
      },
      readSeed: async () => preimage,
      readProof: async () => [new Uint8Array(32).fill(2)],
      readRoot: async () => root,
      leafCount: 64n,
      depth: 6,
      startIndex: 14n,
      bettingDurationSeconds: 30n,
    })(committing, awaiting);
    expect(candidate).not.toBeNull();
    // Offset 1 is index 15, the leaf round 15 committed. Offset 2 would be the cursor.
    expect(askedFor[0]).toBe(1);
  });

  test("falls back to the batch cursor for a leftover round outside the batch", async () => {
    // Re-initializing a spent batch wants the batch, not the round that consumed its
    // last leaf. That round's index belongs to the previous batch and is outside this
    // one's range, so preferring it blindly would refuse the initialization outright.
    const askedFor: number[] = [];
    const spent = house({
      hasActiveRound: false,
      nextRoundId: 33n,
      batchInitialized: false,
      batchStartIndex: 14n,
      batchNextIndex: 19n,
      batchEndIndex: 19n,
    });
    const leftover = round({
      roundId: 18n,
      state: "Completed",
      merkleLeafIndex: 4n,
      seedCommitment: chainLeafHash(new Uint8Array(32).fill(5)),
    });
    const candidate = await createSeedCandidateSource({
      readCommitment: async (index) => {
        askedFor.push(Number(index));
        return chainLeafHash(new Uint8Array(32).fill(5));
      },
      readSeed: async () => new Uint8Array(32).fill(5),
      readProof: async () => [new Uint8Array(32).fill(2)],
      readRoot: async () => new Uint8Array(32).fill(9),
      leafCount: 64n,
      depth: 6,
      startIndex: 19n,
      bettingDurationSeconds: 30n,
    })(spent, leftover);
    expect(candidate).not.toBeNull();
    // Index 19 minus start 19 is offset 0, the first leaf of the new batch.
    expect(askedFor[0]).toBe(0);
  });

  test("refuses without a house", async () => {
    expect(await source()(null, null)).toBeNull();
  });

  test("commits a round past the batch's first leaf", async () => {
    // The regression this pins. Requiring the candidate's start index to equal the
    // house cursor refused every round after the first, because a batch start index
    // never advances and a cursor always does. The stack committed one round and
    // then reported itself blocked forever.
    const candidate = await source()(
      house({ hasActiveRound: false, nextRoundId: 1n, batchNextIndex: 1n }),
      null,
    );
    expect(candidate).not.toBeNull();
    const live = house({ hasActiveRound: false, nextRoundId: 1n, batchNextIndex: 1n });
    const [step] = planRelaySteps(view({ house: live, round: null }));
    expect(step.kind).toBe("commit_game_round");
    const intent = await materializeIntent(
      step,
      view({ house: live, round: null }),
      async () => candidate,
    );
    expect(intent?.action).toBe("commit_game_round");
    expect(intent?.payload.roundId).toBe("1");
  });

  test("still refuses a round the batch does not cover", async () => {
    // The check has to stay: a round outside the committed batch cannot be proved
    // against its root, so refusing it is the point.
    const candidate = await source()(
      house({ hasActiveRound: false, nextRoundId: 1n, batchNextIndex: 1n }),
      null,
    );
    const live = house({ hasActiveRound: false, nextRoundId: 9n, batchNextIndex: 9n });
    const [step] = planRelaySteps(view({ house: live, round: null }));
    const reasons: string[] = [];
    const intent = await materializeIntent(
      step,
      view({ house: live, round: null }),
      async () => candidate,
      (r) => reasons.push(r),
    );
    expect(intent).toBeNull();
    // The stated reason names the range, which is what sends a reader to the right place.
    expect(reasons.join(" ")).toContain("0 to 1");
  });

  test("feeds a committable round through the resolver", async () => {
    // One coherent house for both the step and the intent, with the batch actually
    // covering the round. The previous fixture committed round 4 against a two leaf
    // batch starting at 0 and passed only because the check compared the batch start
    // index to the cursor, which happened to be equal.
    // The fixture batch covers indices 0 and 1, so the round is 1.
    const live = house({ hasActiveRound: false, nextRoundId: 1n, batchNextIndex: 1n });
    const candidate = await source()(live, null);
    expect(candidate).not.toBeNull();
    const [step] = planRelaySteps(view({ house: live, round: null }));
    const intent = await materializeIntent(
      step,
      view({ house: live, round: null }),
      async () => candidate,
    );
    expect(intent?.action).toBe("commit_game_round");
    expect(intent?.payload.merkleSiblings).toEqual([
      Buffer.from(new Uint8Array(32).fill(2)).toString("hex"),
    ]);
  });
});

describe("observer blockage reporting", () => {
  /**
   * A house with no active round, so the observer always wants to commit one, and a
   * seed source that cannot supply the index the house is sitting on. That is the
   * exact shape of a local stack whose seed file covers a different range than the
   * batch committed on chain.
   */
  function stalledDependencies() {
    const house = {
      version: 1,
      bump: 255,
      vaultBump: 252,
      mintBump: 254,
      authority: "authority",
      minRoundDurationSeconds: 3n,
      finalizationTimeoutSeconds: 120n,
      activeRoundId: 0n,
      hasActiveRound: false,
      nextRoundId: 13n,
      processing: false,
      batchInitialized: true,
      batchStartIndex: 12n,
      batchNextIndex: 13n,
      batchEndIndex: 14n,
      batchDepth: 1,
      batchTreeSize: 2n,
      batchLeafCount: 2n,
      lockedSol: 0n,
      reservedPayout: 0n,
      totalDeposited: 0n,
      totalWithdrawn: 0n,
      totalStake: 0n,
      totalPayout: 0n,
      totalRefunded: 0n,
      housePnl: 0n,
    };
    const view = {
      house: house as never,
      round: null,
      bets: [],
      unixSeconds: 1_000,
    };
    return {
      read: async () => view,
      enqueue: () => undefined,
      seed: async () => null,
    };
  }

  test("reports the seed mismatch instead of silently doing nothing", async () => {
    const observer = new EngineChainObserver(stalledDependencies() as never);
    const intents = await observer.poll();
    // Nothing is enqueued, which is correct, but the reason is not left implicit.
    expect(intents).toEqual([]);
    expect(observer.blocked).toHaveLength(1);
    expect(observer.blocked[0]?.step).toBe("commit_game_round");
    expect(observer.blocked[0]?.roundId).toBe("13");
  });

  test("reports the reason the refusing code gave, not a guess", async () => {
    const observer = new EngineChainObserver(stalledDependencies() as never);
    await observer.poll();
    const blocked = observer.blocked[0];
    // The seed source is what has nothing here, so that is the stated reason.
    expect(blocked?.reason).toContain("no candidate");
    // The batch context is carried separately, so the reader still has both ranges
    // without them being confused for the cause.
    expect(blocked?.batch).toContain("13");
    expect(blocked?.batch).toContain("12");
    expect(blocked?.batch).toContain("14");
  });

  test("calls onBlocked so the operator can see it", async () => {
    const seen: unknown[] = [];
    const observer = new EngineChainObserver({
      ...stalledDependencies(),
      onBlocked: (blocked: unknown) => seen.push(blocked),
    } as never);
    await observer.poll();
    expect(seen).toHaveLength(1);
  });

  test("reports nothing blocked when the chain needs no action", async () => {
    // An empty batch is not a blockage: there is genuinely nothing to do, and
    // calling that a fault would train the operator to ignore the signal.
    const deps = stalledDependencies();
    const observer = new EngineChainObserver({
      ...deps,
      read: async () => ({ house: null, round: null, bets: [], unixSeconds: 1_000 }),
    } as never);
    const intents = await observer.poll();
    expect(intents).toEqual([]);
    expect(observer.blocked).toEqual([]);
  });

  test("clears the blockage once the seed becomes available", async () => {
    const deps = stalledDependencies();
    const enqueued: unknown[] = [];
    let available = false;
    const observer = new EngineChainObserver({
      ...deps,
      enqueue: (intent: unknown) => {
        enqueued.push(intent);
      },
      // The candidate has to start at the house cursor. One that starts anywhere
      // else is refused, which is the same mismatch this whole report is about.
      seed: async () =>
        available
          ? ({
              root: new Uint8Array(32),
              commitment: new Uint8Array(32),
              preimage: new Uint8Array(32),
              proof: [],
              startIndex: 13n,
              leafCount: 2n,
              depth: 1,
              bettingDurationSeconds: 120n,
            } as never)
          : null,
    } as never);
    await observer.poll();
    expect(observer.blocked).toHaveLength(1);
    expect(enqueued).toHaveLength(0);
    available = true;
    await observer.poll();
    expect(observer.blocked).toEqual([]);
    expect(enqueued).toHaveLength(1);
  });
});

describe("chain reconciler", () => {
  test("adopts the chain's round when the local one is stale and non terminal", async () => {
    // The deadlock this pins. The chain's active round is authoritative, so a local
    // round with a different id is over even when the controller never reached a
    // terminal phase for it. Refusing to move until it settled was unreachable,
    // because only the round already held is ever advanced: an engine that restarted
    // mid-round sat on that round forever, streaming a betting phase for a round the
    // chain had finished, with no error reported.
    const committed: number[] = [];
    let held: { roundId: bigint; phase: string } | null = { roundId: 41n, phase: "betting" };
    const reconciler = new ChainReconciler({
      runtime: {
        get current() {
          return held;
        },
        applyObservedBets: () => held,
        abandonRound: (roundId: bigint) => {
          if (held === null || held.roundId !== roundId) return false;
          held = null;
          return true;
        },
        commitRound: (input: { roundId: bigint }) => {
          committed.push(Number(input.roundId));
          held = { roundId: input.roundId, phase: "betting" };
        },
      } as never,
      read: async () => ({}) as never,
      finalizationEvidence: async () => null,
    });
    const outcome = await reconciler.reconcileFrom({
      house: house({
        hasActiveRound: true,
        activeRoundId: 42n,
        nextRoundId: 43n,
        batchInitialized: true,
        batchStartIndex: 14n,
        batchNextIndex: 43n,
        batchEndIndex: 78n,
      }),
      round: round({ roundId: 42n, state: "Betting", merkleLeafIndex: 28n }),
      bets: [],
      unixSeconds: 1_000,
    } as never);
    expect(committed).toEqual([42]);
    expect(outcome.roundId).toBe(42n);
  });
});

describe("engine enqueued key memory", () => {
  test("forgets old keys instead of growing for the life of the process", () => {
    // The engine runs for days. Without a bound this set was the one piece of state that
    // grew without limit, at roughly a megabyte an hour, and nothing about it is a
    // correctness requirement: the relayer deduplicates on the key, so a forgotten key
    // costs one redundant request rather than a repeated action.
    const observer = new EngineChainObserver({
      read: async () => view(),
      enqueue: () => {},
      pollIntervalMs: 100,
      sleep: async () => {},
    });

    const total = 5000;
    for (let roundId = 1; roundId <= total; roundId += 1) {
      observer.rememberEnqueued(`settle_cashout:${roundId}:${PLAYER_A}`);
    }

    const remembered = observer.enqueuedKeys().length;
    // Bounded, and still large enough that no realistic poll finds its key missing.
    expect(remembered).toBeLessThan(total);
    expect(remembered).toBeGreaterThan(0);
    // The newest key, which is the one a poll would consult, is still there.
    expect(observer.enqueuedKeys().includes(`settle_cashout:${total}:${PLAYER_A}`)).toBe(true);
    // The oldest is gone, which is what bounds it.
    expect(observer.enqueuedKeys().includes(`settle_cashout:1:${PLAYER_A}`)).toBe(false);
  });
});

describe("engine behaviour under a throttled endpoint", () => {
  test("recognises a rate limit and does not mistake other failures for one", () => {
    // The distinction decides whether to back off, so getting it wrong is expensive in
    // one direction or the other: treating every error as a throttle would slow a healthy
    // stream to a crawl, and missing a real throttle would keep hammering a limit that is
    // already refusing us.
    expect(isThrottleError(new Error("HTTP error (429): Too Many Requests"))).toBe(true);
    expect(isThrottleError(new Error("429 Too Many Requests"))).toBe(true);
    expect(isThrottleError(new Error("rpc rate limit exceeded"))).toBe(true);
    expect(isThrottleError("the chain observer poll failed: HTTP error (429)")).toBe(true);

    expect(isThrottleError(new Error("HTTP error (500): Internal Server Error"))).toBe(false);
    expect(isThrottleError(new Error("GameRound account was not found"))).toBe(false);
  });

  test("backs off while throttled and recovers on the first good poll", async () => {
    // Retrying a 429 on a fixed schedule does not get under the limit any sooner, it just
    // keeps the account throttled. So the delay has to grow, and it has to collapse again
    // as soon as a poll succeeds, or a single bad minute would slow the stream for good.
    const delays: number[] = [];
    let failing = true;
    const observer = new EngineChainObserver({
      read: async () => {
        if (failing) throw new Error("HTTP error (429): Too Many Requests");
        return view();
      },
      enqueue: () => {},
      pollIntervalMs: 100,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
        if (delays.length >= 6) {
          failing = false;
          observer.stop();
        }
      },
    });

    observer.start();
    await Bun.sleep(60);

    // Grows while the endpoint refuses, rather than staying pinned at the base interval.
    expect(delays[0]).toBe(100);
    expect(delays[1]).toBeGreaterThan(delays[0]);
    expect(delays[3]).toBeGreaterThan(delays[1]);
    // And the throttle is reported, so health can explain a read-only app.
    expect(observer.throttleState().throttled).toBe(true);
    expect(observer.throttleState().message).toContain("429");
    expect(observer.throttleState().consecutiveFailures).toBeGreaterThan(1);
  });

  test("does not back off for an ordinary read failure", async () => {
    // A rejected or malformed read fails identically at any interval, so slowing the whole
    // stream down over it would penalise every other reader for one bad response.
    const delays: number[] = [];
    const observer = new EngineChainObserver({
      read: async () => {
        throw new Error("HTTP error (500): Internal Server Error");
      },
      enqueue: () => {},
      pollIntervalMs: 100,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
        if (delays.length >= 4) observer.stop();
      },
    });

    observer.start();
    await Bun.sleep(60);

    expect(delays.length).toBeGreaterThanOrEqual(4);
    expect(new Set(delays).size).toBe(1);
    expect(delays[0]).toBe(100);
    expect(observer.throttleState().throttled).toBe(false);
  });
  test("stops backing off once the failure stops being a throttle", async () => {
    // One throttle used to make every later error back off too, because the flag was
    // sticky. So a stream that recovered, and then hit an ordinary 500, would double its
    // delay on every failure for a reason waiting cannot fix.
    const delays: number[] = [];
    const errors: (Error | null)[] = [
      new Error("HTTP error (429): Too Many Requests"),
      new Error("HTTP error (429): Too Many Requests"),
      new Error("HTTP error (500): Internal Server Error"),
      new Error("HTTP error (500): Internal Server Error"),
      new Error("HTTP error (500): Internal Server Error"),
    ];
    let index = 0;
    const observer = new EngineChainObserver({
      read: async () => {
        const error = errors[index++];
        if (error !== undefined && error !== null) throw error;
        return view();
      },
      enqueue: () => {},
      pollIntervalMs: 100,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
        if (delays.length >= errors.length) observer.stop();
      },
    });

    observer.start();
    await Bun.sleep(60);

    // Grown for the two throttles, then flat at the base interval for the rest.
    expect(delays[0]).toBe(100);
    expect(delays[1]).toBeGreaterThan(delays[0]);
    expect(delays[2]).toBe(100);
    expect(delays[3]).toBe(100);
    expect(delays[4]).toBe(100);
    expect(observer.throttleState().throttled).toBe(false);
  });
});
