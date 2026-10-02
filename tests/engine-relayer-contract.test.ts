import { describe, expect, test } from "bun:test";
import type { DecodedGameRound, DecodedHouseBankroll, DecodedUserBet } from "../packages/chain/src";
import { getInstruction, IDL, instructionDiscriminator } from "../packages/chain/src";
import { seedCommitment } from "../packages/protocol/src/crypto";
import {
  type ChainView,
  materializeIntent,
  planRelaySteps,
  type SeedCandidate,
} from "../services/engine/src/observer";
import type { JobRecord } from "../services/relayer/src/jobs";
import {
  ChainInstructionResolver,
  type PlayerSignerProvider,
} from "../services/relayer/src/resolver";

const AUTHORITY = {
  address: "CAsUb3Wt8Hxm1mnzuTkzH7M1KPmtJheEHYB7oGJkvJUo",
  signBytes: async () => new Uint8Array(64),
} as never;
const PLAYER = "C8cGhS5iox7HAGMQFjcw4zMeD8xY1w7Us3qKh9rGkief";
const OTHER_PLAYER = "BZn6YL4Xc3ES82KfwnuRic1F1AyZQNHHFWcnpoEMuK95";

const playerSigners: PlayerSignerProvider = {
  signerFor: async (_job, player) =>
    ({ address: player, signBytes: async () => new Uint8Array(64) }) as never,
};

const PREIMAGE = new Uint8Array(32).fill(5);

function house(overrides: Partial<DecodedHouseBankroll> = {}): DecodedHouseBankroll {
  return {
    version: 1,
    bump: 254,
    vaultBump: 255,
    mintBump: 255,
    authority: AUTHORITY.address,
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
    authority: AUTHORITY.address,
    seedCommitment: seedCommitment(PREIMAGE),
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
    player: PLAYER,
    stakeLamports: 1_000_000n,
    autoCashoutBps: 20_000,
    maxPayoutLamports: 2_000_000n,
    status: "Pending",
    settledAt: 0n,
    ...overrides,
  } as DecodedUserBet;
}

function seedCandidate(current: DecodedGameRound): SeedCandidate {
  return {
    startIndex: 0n,
    leafCount: 2n,
    depth: 1,
    root: current.merkleRoot,
    commitment: seedCommitment(PREIMAGE),
    preimage: PREIMAGE,
    proof: [new Uint8Array(32).fill(2)],
    bettingDurationSeconds: 30n,
  };
}

function toJob(intent: {
  idempotencyKey: string;
  action: JobRecord["action"];
  roundId: bigint | null;
  player: string | null;
  payload: Record<string, unknown>;
}): JobRecord {
  return {
    idempotencyKey: intent.idempotencyKey,
    action: intent.action,
    roundId: intent.roundId === null ? null : intent.roundId.toString(),
    player: intent.player,
    payload: intent.payload,
    status: "processing",
    attempts: 1,
    nextAttemptAt: 0,
    signature: null,
    blockhash: null,
    lastValidBlockHeight: null,
    signedTransaction: null,
    observedSlot: null,
    confirmationStatus: null,
    errorCode: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

const SCENARIOS: Array<{ name: string; view: ChainView }> = [
  {
    name: "seed batch is missing",
    view: { house: house({ batchInitialized: false }), round: null, bets: [], unixSeconds: 1_500 },
  },
  {
    name: "house is idle and a new round is due",
    view: {
      // Round 3 is outside a batch that covers 0 and 1, and the program could never
      // prove it against that root, so the fixture commits a round the batch holds.
      house: house({ hasActiveRound: false, nextRoundId: 1n, batchNextIndex: 1n }),
      round: null,
      bets: [],
      unixSeconds: 1_500,
    },
  },
  {
    name: "betting window elapsed",
    view: { house: house(), round: round(), bets: [], unixSeconds: 2_000 },
  },
  {
    name: "betting expired past the deadline",
    view: {
      house: house(),
      round: round(),
      bets: [bet(), bet({ player: OTHER_PLAYER, status: "Refunded" })],
      unixSeconds: 3_000,
    },
  },
  {
    name: "reveal is due",
    view: {
      house: house(),
      round: round({ state: "AwaitingFinalization" }),
      bets: [],
      unixSeconds: 2_000,
    },
  },
  {
    name: "reveal never arrived",
    view: {
      house: house(),
      round: round({ state: "AwaitingFinalization" }),
      bets: [bet()],
      unixSeconds: 3_000,
    },
  },
  {
    name: "settlements are outstanding",
    view: {
      house: house(),
      round: round({ state: "Finalized", betCount: 2n }),
      bets: [bet(), bet({ player: OTHER_PLAYER })],
      unixSeconds: 2_500,
    },
  },
  {
    name: "a finalized round with one bet still open",
    view: {
      house: house(),
      round: round({ state: "Finalized", betCount: 1n, settledBets: 0n }),
      bets: [bet({ status: "Pending" })],
      unixSeconds: 2_500,
    },
  },
  {
    name: "expired round with pending refunds",
    view: {
      house: house(),
      round: round({ state: "Expired" }),
      bets: [bet()],
      unixSeconds: 4_000,
    },
  },
];

describe("engine and relayer payload contract", () => {
  for (const scenario of SCENARIOS) {
    test(`every planned step from the ${scenario.name} resolves on the relayer`, async () => {
      const steps = planRelaySteps(scenario.view);
      expect(steps.length).toBeGreaterThan(0);
      const resolver = new ChainInstructionResolver({
        authority: AUTHORITY,
        playerSigners,
      });
      for (const step of steps) {
        const intent = await materializeIntent(step, scenario.view, async () =>
          seedCandidate(scenario.view.round ?? round()),
        );
        if (intent === null) throw new Error(`${step.kind} produced no intent`);
        const job = toJob(intent);
        const built = await resolver.resolve(job);
        expect(built.instructions).toHaveLength(1);
        const instruction = built.instructions[0];
        expect(String(instruction.programAddress)).toBe(IDL.address);
        expect(Array.from(instruction.data ?? []).slice(0, 8)).toEqual(
          Array.from(instructionDiscriminator(step.kind)),
        );
        expect(instruction.accounts?.length).toBe(getInstruction(step.kind).accounts.length);
      }
    });
  }

  test("covers every relayable action the engine can plan", () => {
    const planned = new Set<string>();
    for (const scenario of SCENARIOS) {
      for (const step of planRelaySteps(scenario.view)) planned.add(step.kind);
    }
    // complete_round is deliberately absent: it requires the round to still be the
    // house's active round, and every terminal path in the program releases that
    // itself, so planning it could only ever race and be refused. It stays relayable
    // for a manual recovery and is covered by the resolution test below.
    expect([...planned].sort()).toEqual(
      [
        "close_betting",
        "commit_game_round",
        "expire_round",
        "finalize_round",
        "initialize_seed_batch",
        "refund_expired_round",
        "settle_cashout",
      ].sort(),
    );
  });

  test("still resolves complete_round for a manual recovery", async () => {
    // The relayer must be able to dispatch it even though the observer never plans
    // it, because the recovery path is exactly where it is useful.
    const resolver = new ChainInstructionResolver({ authority: AUTHORITY, playerSigners });
    const built = await resolver.resolve({
      idempotencyKey: "complete_round:0",
      action: "complete_round",
      roundId: 0n,
      player: null,
      payload: {},
      status: "pending",
      attempts: 0,
      nextAttemptAt: 0,
      signature: null,
      blockhash: null,
      lastValidBlockHeight: null,
      signedTransaction: null,
      observedSlot: null,
      confirmationStatus: null,
      errorCode: null,
      createdAt: 0,
      updatedAt: 0,
    });
    expect(built.instructions).toHaveLength(1);
    expect(String(built.instructions[0].programAddress)).toBe(IDL.address);
    expect(Array.from(built.instructions[0].data ?? []).slice(0, 8)).toEqual(
      Array.from(instructionDiscriminator("complete_round")),
    );
  });

  test("player scoped intents name the player the relayer will sign for", async () => {
    const view: ChainView = {
      house: house(),
      round: round({ state: "Finalized", betCount: 1n }),
      bets: [bet()],
      unixSeconds: 2_500,
    };
    const [step] = planRelaySteps(view);
    const intent = await materializeIntent(step, view, async () => null);
    if (intent === null) throw new Error("the settlement step produced no intent");
    const built = await new ChainInstructionResolver({
      authority: AUTHORITY,
      playerSigners,
    }).resolve(toJob(intent));
    const signers = (built.instructions[0].accounts ?? [])
      .map((account) => (account as unknown as { signer?: { address: string } }).signer?.address)
      .filter((value): value is string => typeof value === "string");
    expect(signers).toEqual([]);
    expect(intent?.player).toBe(PLAYER);
  });
});
