import type { DecodedGameRound, DecodedHouseBankroll, DecodedUserBet } from "@crashooor/chain";
import { chainLeafHash } from "@crashooor/protocol/crypto";

export type ObserverStepKind =
  | "initialize_seed_batch"
  | "commit_game_round"
  | "close_betting"
  | "finalize_round"
  | "settle_cashout"
  | "expire_round"
  | "complete_round"
  | "refund_expired_round";

export type ObserverStep = {
  kind: ObserverStepKind;
  roundId: bigint | null;
  player: string | null;
  reason: string;
};

export type ChainView = {
  house: DecodedHouseBankroll | null;
  round: DecodedGameRound | null;
  bets: DecodedUserBet[];
  unixSeconds: number;
  /**
   * The vault's lamport balance and the hSOL mint's supply.
   *
   * The house account carries neither, so the stream's headline numbers could not
   * be filled in from it alone and were served as zero. They are read directly
   * here, where the reader already has an RPC client.
   */
  vaultLamports?: bigint;
  hsolSupply?: bigint;
  /**
   * The slot the vault balance was observed at.
   *
   * It is taken from the balance read's own context rather than fetched separately,
   * so the slot always describes the exact snapshot the numbers were read at. Two
   * independent reads can land in different slots and report a slot that matches
   * neither.
   */
  slot?: bigint | null;
};

/**
 * A step the chain needs that this engine cannot perform, and why.
 *
 * The usual cause is a seed the local batch cannot supply. The engine holds a seed
 * file with a fixed range of indices while the house holds a cursor into a batch
 * that was committed on chain, and nothing forces those two ranges to line up. When
 * they do not, the round simply never opens.
 */
export type ObserverBlockage = {
  step: ObserverStepKind;
  roundId: string | null;
  reason: string;
};

/**
 * Why a planned step could not be turned into an action.
 *
 * The batch ranges are named explicitly because the whole failure is a mismatch
 * between them: the local file covers one range and the house's cursor sits in
 * another, and a message that just says "no seed" leaves the reader to guess which
 * of the two numbers is wrong.
 */
function describeBlockage(step: ObserverStep, view: ChainView): ObserverBlockage {
  const house = view.house;
  const batch =
    house === null
      ? "the house account is unreadable"
      : `the house cursor is at index ${String(house.batchNextIndex)} ` +
        `and the committed batch covers ${String(house.batchStartIndex)} to ` +
        `${String(house.batchEndIndex)}`;
  return {
    step: step.kind,
    roundId: step.roundId === null ? null : step.roundId.toString(),
    reason: `the local seed batch cannot supply index ${
      step.roundId === null ? String(house?.batchNextIndex ?? 0) : step.roundId.toString()
    }; ${batch}`,
  };
}

export type RelayIntent = {
  idempotencyKey: string;
  action: ObserverStepKind;
  roundId: bigint | null;
  player: string | null;
  payload: Record<string, unknown>;
  reason: string;
};

export type SeedCandidate = {
  startIndex: bigint;
  leafCount: bigint;
  depth: number;
  root: Uint8Array;
  commitment: Uint8Array;
  preimage: Uint8Array;
  proof: Uint8Array[];
  bettingDurationSeconds: bigint;
};

const TERMINAL_BET_STATUSES = new Set(["Lost", "Paid", "Refunded"]);

function isTerminalBet(bet: DecodedUserBet): boolean {
  return TERMINAL_BET_STATUSES.has(bet.status);
}

function elapsed(unixSeconds: number, target: bigint): boolean {
  return BigInt(unixSeconds) >= target;
}

function openBets(bets: DecodedUserBet[]): DecodedUserBet[] {
  return bets.filter((bet) => !isTerminalBet(bet));
}

function hex(value: Uint8Array): string {
  return Buffer.from(value).toString("hex");
}

/**
 * Derives the work required to move the protocol forward from a chain
 * snapshot. Steps are ordered so that a whole plan can be enqueued in one
 * pass: prerequisites come before the work that depends on them, and no
 * further steps of the same round are planned once an earlier one is due.
 */
export function planRelaySteps(view: ChainView): ObserverStep[] {
  const { house, round, bets, unixSeconds } = view;
  if (house === null) return [];
  const steps: ObserverStep[] = [];

  if (!house.batchInitialized) {
    steps.push({
      kind: "initialize_seed_batch",
      roundId: null,
      player: null,
      reason: "the house has no seed batch",
    });
    return steps;
  }

  if (!house.hasActiveRound) {
    if (round !== null && round.state === "Finalized" && openBets(bets).length === 0) {
      steps.push({
        kind: "complete_round",
        roundId: round.roundId,
        player: null,
        reason: "the round was finalized but the house never cleared it",
      });
      return steps;
    }
    steps.push({
      kind: "commit_game_round",
      roundId: house.nextRoundId,
      player: null,
      reason: "the house has no active round",
    });
    return steps;
  }

  if (round === null || round.roundId !== house.activeRoundId) return steps;

  switch (round.state) {
    case "Betting": {
      if (elapsed(unixSeconds, round.finalizationDeadline)) {
        steps.push({
          kind: "expire_round",
          roundId: round.roundId,
          player: null,
          reason: "the finalization deadline elapsed while betting was open",
        });
        steps.push(...refundSteps(round, bets, "the round expired before betting closed"));
        return steps;
      }
      if (elapsed(unixSeconds, round.bettingEndsAt)) {
        steps.push({
          kind: "close_betting",
          roundId: round.roundId,
          player: null,
          reason: "the betting window elapsed",
        });
      }
      return steps;
    }
    case "AwaitingFinalization": {
      if (elapsed(unixSeconds, round.finalizationDeadline)) {
        steps.push({
          kind: "expire_round",
          roundId: round.roundId,
          player: null,
          reason: "the round was never revealed before its deadline",
        });
        steps.push(...refundSteps(round, bets, "the round expired unrevealed"));
        return steps;
      }
      if (elapsed(unixSeconds, round.minFinalizeAt)) {
        steps.push({
          kind: "finalize_round",
          roundId: round.roundId,
          player: null,
          reason: "the round is awaiting a reveal",
        });
      }
      return steps;
    }
    case "Finalized":
    case "Completed": {
      for (const bet of openBets(bets)) {
        steps.push({
          kind: "settle_cashout",
          roundId: round.roundId,
          player: String(bet.player),
          reason: "the round is revealed and this bet is still open",
        });
      }
      if (openBets(bets).length === 0 && round.state === "Finalized") {
        steps.push({
          kind: "complete_round",
          roundId: round.roundId,
          player: null,
          reason: "every bet on the round is terminal",
        });
      }
      return steps;
    }
    case "Expired": {
      steps.push(...refundSteps(round, bets, "the round expired"));
      if (openBets(bets).length === 0) {
        steps.push({
          kind: "complete_round",
          roundId: round.roundId,
          player: null,
          reason: "every refunded bet is terminal",
        });
      }
      return steps;
    }
    default:
      return steps;
  }
}

function refundSteps(
  round: DecodedGameRound,
  bets: DecodedUserBet[],
  reason: string,
): ObserverStep[] {
  return openBets(bets).map((bet) => ({
    kind: "refund_expired_round" as const,
    roundId: round.roundId,
    player: String(bet.player),
    reason,
  }));
}

/**
 * Turns a planned step into a relay intent. Steps that need preimage material
 * are only produced when the seed source can satisfy them, so the relayer
 * never receives a half built payload.
 */
export async function materializeIntent(
  step: ObserverStep,
  view: ChainView,
  seed: () => Promise<SeedCandidate | null>,
): Promise<RelayIntent | null> {
  const roundId = step.roundId;
  switch (step.kind) {
    case "initialize_seed_batch": {
      const candidate = await seed();
      if (candidate === null) return null;
      if (view.house !== null && candidate.startIndex !== view.house.batchNextIndex) {
        return null;
      }
      return {
        idempotencyKey: `initialize_seed_batch:${candidate.startIndex}:${candidate.leafCount}:${candidate.depth}`,
        action: step.kind,
        roundId: null,
        player: null,
        payload: {
          root: hex(candidate.root),
          startIndex: candidate.startIndex.toString(),
          leafCount: candidate.leafCount.toString(),
          depth: candidate.depth,
        },
        reason: step.reason,
      };
    }
    case "commit_game_round": {
      if (roundId === null) return null;
      const candidate = await seed();
      if (candidate === null) return null;
      if (view.house !== null && candidate.startIndex !== view.house.batchNextIndex) {
        return null;
      }
      return {
        idempotencyKey: `commit_game_round:${roundId}`,
        action: step.kind,
        roundId,
        player: null,
        payload: {
          roundId: roundId.toString(),
          seedCommitment: hex(candidate.commitment),
          merkleSiblings: candidate.proof.map(hex),
          bettingDurationSeconds: candidate.bettingDurationSeconds.toString(),
        },
        reason: step.reason,
      };
    }
    case "finalize_round": {
      if (roundId === null) return null;
      const candidate = await seed();
      if (candidate === null) return null;
      const commitment = view.round?.seedCommitment;
      if (commitment === undefined) return null;
      if (candidate.preimage.length !== 32) return null;
      const revealed = chainLeafHash(candidate.preimage);
      if (Buffer.from(revealed).equals(Buffer.from(commitment)) === false) {
        return null;
      }
      return {
        idempotencyKey: `finalize_round:${roundId}`,
        action: step.kind,
        roundId,
        player: null,
        payload: {
          roundId: roundId.toString(),
          seed: hex(candidate.preimage),
        },
        reason: step.reason,
      };
    }
    case "close_betting":
    case "expire_round":
    case "complete_round":
    case "settle_cashout":
    case "refund_expired_round": {
      if (roundId === null) return null;
      const scope = step.player === null ? `${roundId}` : `${roundId}:${step.player}`;
      return {
        idempotencyKey: `${step.kind}:${scope}`,
        action: step.kind,
        roundId,
        player: step.player,
        payload: { roundId: roundId.toString() },
        reason: step.reason,
      };
    }
    default:
      return null;
  }
}

export type ObserverDependencies = {
  read: () => Promise<ChainView>;
  enqueue: (intent: RelayIntent) => Promise<void> | void;
  seed?: () => Promise<SeedCandidate | null>;
  pollIntervalMs?: number;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  onError?: (error: unknown) => void;
  /**
   * Called when the chain needs a step this engine cannot perform.
   *
   * Without it the observer simply stops doing anything while continuing to report
   * itself healthy, which is indistinguishable from a chain with nothing to do.
   */
  onBlocked?: (blocked: ObserverBlockage[]) => void;
  /**
   * Publishes what the observer just read, so the realtime stream can carry it.
   *
   * This was missing, and it is why the web app could never leave read only. The
   * observer read the chain correctly and planned the right relay steps, but
   * nothing handed the state it had read to the broadcaster, so every snapshot was
   * served with a zero bankroll and a null slot. The app treats anything but a
   * live stream as read only and disables every signed control, so the whole game
   * was unplayable through the browser while looking correctly configured.
   *
   * The same class of gap as a built instruction with nothing calling it: the
   * capability existed on both sides and the wire between them did not.
   */
  publish?: (view: ChainView) => void;
};

export class EngineChainObserver {
  private readonly read: ObserverDependencies["read"];
  private readonly enqueue: ObserverDependencies["enqueue"];
  private readonly seed: NonNullable<ObserverDependencies["seed"]>;
  private readonly pollIntervalMs: number;
  private readonly sleep: NonNullable<ObserverDependencies["sleep"]>;
  private readonly onError: (error: unknown) => void;
  private readonly onBlocked: (blocked: ObserverBlockage[]) => void;
  private lastBlocked: ObserverBlockage[] = [];
  private readonly publish: (view: ChainView) => void;
  private readonly enqueued = new Set<string>();
  private abortController: AbortController | null = null;
  private loop: Promise<void> | null = null;

  constructor(dependencies: ObserverDependencies) {
    this.read = dependencies.read;
    this.enqueue = dependencies.enqueue;
    this.seed = dependencies.seed ?? (async () => null);
    this.pollIntervalMs = dependencies.pollIntervalMs ?? 1_000;
    this.sleep = dependencies.sleep ?? defaultSleep;
    this.onError = dependencies.onError ?? (() => undefined);
    this.onBlocked = dependencies.onBlocked ?? (() => undefined);
    this.publish = dependencies.publish ?? (() => undefined);
    if (!Number.isFinite(this.pollIntervalMs) || this.pollIntervalMs < 100) {
      throw new Error("observer poll interval is invalid");
    }
  }

  get isRunning(): boolean {
    return this.loop !== null;
  }

  /**
   * The steps the chain needs and this engine cannot perform, as of the last poll.
   *
   * Empty when there is genuinely nothing to do and also when the engine is merely
   * waiting, so it is reported alongside the round rather than as a status of its
   * own.
   */
  get blocked(): readonly ObserverBlockage[] {
    return this.lastBlocked;
  }

  async poll(): Promise<RelayIntent[]> {
    const view = await this.read();
    // Published before anything else can fail, so a step that is refused still
    // leaves the stream current. Publishing last would mean a relayer that rejects
    // a step silently holds the UI at the previous round, which looks like a stuck
    // chain rather than a refused action.
    this.publish(view);
    const steps = planRelaySteps(view);
    const intents: RelayIntent[] = [];
    const blocked: ObserverBlockage[] = [];
    for (const step of steps) {
      const intent = await materializeIntent(step, view, this.seed);
      if (intent === null) {
        // A step the chain needs and this engine cannot perform. It used to be
        // dropped without a word, every second, forever: the observer stayed
        // healthy, the stream stayed live, the round never advanced, and nothing
        // anywhere said why. A stall that looks like idleness is the worst kind to
        // debug, so the reason is recorded and reported instead.
        blocked.push(describeBlockage(step, view));
        continue;
      }
      if (this.enqueued.has(intent.idempotencyKey)) continue;
      await this.enqueue(intent);
      this.enqueued.add(intent.idempotencyKey);
      intents.push(intent);
    }
    this.lastBlocked = blocked;
    if (blocked.length > 0) this.onBlocked(blocked);
    return intents;
  }

  start(): void {
    if (this.loop) return;
    const controller = new AbortController();
    this.abortController = controller;
    this.loop = (async () => {
      while (!controller.signal.aborted) {
        try {
          await this.poll();
        } catch (error) {
          this.onError(error);
        }
        try {
          await this.sleep(this.pollIntervalMs, controller.signal);
        } catch {
          return;
        }
      }
    })();
  }

  async stop(): Promise<void> {
    const controller = this.abortController;
    if (!controller) return;
    controller.abort();
    this.abortController = null;
    const loop = this.loop;
    this.loop = null;
    await loop?.catch(() => undefined);
  }
}

function defaultSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("observer stopped"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("observer stopped"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type SeedSourceOptions = {
  readCommitment: (index: bigint) => Promise<Uint8Array>;
  readSeed: (index: bigint) => Promise<Uint8Array>;
  readProof: (index: bigint) => Promise<Uint8Array[]>;
  readRoot: () => Promise<Uint8Array>;
  leafCount: bigint;
  depth: number;
  startIndex: bigint;
  bettingDurationSeconds: bigint;
};

/**
 * Builds a seed candidate for the house's current batch cursor. The candidate
 * is refused when the manifest does not line up with the chain, so a stale or
 * mismatched seed file can never be revealed.
 */
export function createSeedCandidateSource(
  options: SeedSourceOptions,
): (
  house: DecodedHouseBankroll | null,
  round: DecodedGameRound | null,
) => Promise<SeedCandidate | null> {
  return async (house, round) => {
    if (house === null) return null;
    const index = house.batchInitialized ? house.batchNextIndex : house.batchEndIndex;
    if (index < options.startIndex || index >= options.startIndex + options.leafCount) {
      return null;
    }
    const offset = index - options.startIndex;
    const [commitment, preimage, proof, root] = await Promise.all([
      options.readCommitment(offset),
      options.readSeed(offset),
      options.readProof(offset),
      options.readRoot(),
    ]);
    const wanted = round?.state === "AwaitingFinalization" ? round.seedCommitment : commitment;
    if (Buffer.from(wanted).equals(Buffer.from(commitment)) === false) {
      return null;
    }
    return {
      startIndex: options.startIndex,
      leafCount: options.leafCount,
      depth: options.depth,
      root,
      commitment,
      preimage,
      proof,
      bettingDurationSeconds: options.bettingDurationSeconds,
    };
  };
}
