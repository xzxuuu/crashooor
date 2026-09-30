import { describe, expect, test } from "bun:test";
import type { DecodedGameRound, DecodedHouseBankroll, DecodedUserBet } from "@crashooor/chain";
import { chainLeafHash } from "@crashooor/protocol/crypto";
import type { Address } from "@solana/kit";
import {
  type ChainView,
  createSeedCandidateSource,
  EngineChainObserver,
  materializeIntent,
  planRelaySteps,
  type RelayIntent,
  type SeedCandidate,
} from "../src/observer";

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
    commitment: chainLeafHash(preimage),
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
    const allTerminal = view({
      round: round({ state: "Finalized", betCount: 1n, settledBets: 1n }),
      bets: [bet({ status: "Paid" })],
    });
    expect(planRelaySteps(allTerminal).map((step) => step.kind)).toEqual(["complete_round"]);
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

  test("completes a finalized round the house already released", () => {
    const stranded = view({
      house: house({ hasActiveRound: false }),
      round: round({ state: "Finalized", betCount: 1n, settledBets: 1n }),
      bets: [bet({ status: "Paid" })],
    });
    expect(planRelaySteps(stranded).map((step) => step.kind)).toEqual(["complete_round"]);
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
      seedCommitment: chainLeafHash(preimage),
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

  test("refuses without a house", async () => {
    expect(await source()(null, null)).toBeNull();
  });

  test("feeds a committable round through the resolver", async () => {
    const candidate = await source()(house({ hasActiveRound: false, nextRoundId: 4n }), null);
    expect(candidate).not.toBeNull();
    const [step] = planRelaySteps(
      view({ house: house({ hasActiveRound: false, nextRoundId: 4n }), round: null }),
    );
    const intent = await materializeIntent(
      step,
      view({ house: house({ hasActiveRound: false }) }),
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

  test("names both ranges so it is clear which number is wrong", async () => {
    const observer = new EngineChainObserver(stalledDependencies() as never);
    await observer.poll();
    const reason = observer.blocked[0]?.reason ?? "";
    // The house cursor and the committed batch range, so the mismatch is legible
    // without reading the chain again.
    expect(reason).toContain("13");
    expect(reason).toContain("12");
    expect(reason).toContain("14");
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
