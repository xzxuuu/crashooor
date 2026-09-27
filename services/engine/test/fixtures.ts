import type { DecodedGameRound, DecodedHouseBankroll, DecodedUserBet } from "@crashooor/chain";
import { chainLeafHash, seedCommitment } from "@crashooor/protocol/crypto";
import { merkleNode } from "@crashooor/protocol/merkle";
import type { GameOutcome } from "@crashooor/protocol/outcome";
import type { ChainView } from "../src/observer";
import type { CommitInput, ReconcilerRuntime } from "../src/reconciler";
import { EngineRuntime } from "../src/runtime";
import { type FinalizationObservation, RoundController } from "../src/state";

export const NOW_MS = 2_500_000;
export const PREIMAGE = new Uint8Array(32).fill(5);
export const COMMITMENT = seedCommitment(PREIMAGE);
export const SIBLING = new Uint8Array(32).fill(2);
export const ROOT = merkleNode(chainLeafHash(COMMITMENT), SIBLING);

export function house(overrides: Partial<DecodedHouseBankroll> = {}): DecodedHouseBankroll {
  return {
    hasActiveRound: true,
    activeRoundId: 4n,
    nextRoundId: 5n,
    batchInitialized: true,
    batchNextIndex: 0n,
    batchEndIndex: 2n,
    batchDepth: 1,
    ...overrides,
  } as unknown as DecodedHouseBankroll;
}

export function round(overrides: Partial<DecodedGameRound> = {}): DecodedGameRound {
  return {
    version: 1,
    bump: 255,
    roundId: 4n,
    state: "Betting",
    authority: "CAsUb3Wt8Hxm1mnzuTkzH7M1KPmtJheEHYB7oGJkvJUo",
    seedCommitment: COMMITMENT,
    merkleRoot: ROOT,
    merkleLeafIndex: 0n,
    merkleDepth: 1,
    merkleTreeSize: 2n,
    merkleSiblings: [SIBLING, new Uint8Array(32).fill(0)],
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
    crashBps: 42_000,
    instantCrash: false,
    crashTimeMillis: 5_000n,
    finalizedAt: 4_000n,
    ...overrides,
  } as unknown as DecodedGameRound;
}

export function bet(overrides: Partial<DecodedUserBet> = {}): DecodedUserBet {
  return {
    version: 1,
    bump: 255,
    roundId: 4n,
    player: "C8cGhS5iox7HAGMQFjcw4zMeD8xY1w7Us3qKh9rGkief",
    stakeLamports: 1_000_000n,
    autoCashoutBps: 20_000,
    maxPayoutLamports: 2_000_000n,
    status: "Pending",
    settledAt: 0n,
    ...overrides,
  } as unknown as DecodedUserBet;
}

export function chainView(overrides: Partial<ChainView> = {}): ChainView {
  return {
    house: house(),
    round: round(),
    bets: [],
    unixSeconds: 1_500,
    ...overrides,
  };
}

export function finalizationEvidence(
  overrides: Partial<FinalizationObservation> = {},
): FinalizationObservation {
  return {
    roundId: 4n,
    instruction: "finalize_round",
    status: "finalized",
    signature: "sig-1",
    ...overrides,
  };
}

export function runtimeWithOutcome(crashTimeMillis = 100n): EngineRuntime {
  const outcome = (): GameOutcome => ({
    outcomeU: 1n,
    crashBps: 20_000n,
    instantCrash: false,
    crashTimeMillis,
  });
  return new EngineRuntime({
    now: () => NOW_MS,
    controller: new RoundController({ now: () => NOW_MS, outcome: () => outcome() }),
  });
}

export function spyRuntime(): { runtime: ReconcilerRuntime; calls: CommitInput[] } {
  const calls: CommitInput[] = [];
  const target = runtimeWithOutcome();
  const runtime = new Proxy(target, {
    get(inner, property, receiver) {
      if (property === "commitRound") {
        return (input: CommitInput) => {
          calls.push(input);
          return inner.commitRound(input);
        };
      }
      const value = Reflect.get(inner, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(inner) : value;
    },
  }) as unknown as ReconcilerRuntime;
  return { runtime, calls };
}
