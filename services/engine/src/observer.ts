import type { DecodedGameRound, DecodedHouseBankroll, DecodedUserBet } from "@crashooor/chain";
import { seedCommitment } from "@crashooor/protocol/crypto";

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
  /** The house cursor and committed batch range, for context. Null if unreadable. */
  batch: string | null;
};

/**
 * Why a planned step could not be turned into an action.
 *
 * The batch ranges are named explicitly because the whole failure is a mismatch
 * between them: the local file covers one range and the house's cursor sits in
 * another, and a message that just says "no seed" leaves the reader to guess which
 * of the two numbers is wrong.
 */
function describeBatch(view: ChainView): string | null {
  const house = view.house;
  if (house === null) return null;
  return `the house cursor is at index ${String(house.batchNextIndex)} and the committed batch covers ${String(
    house.batchStartIndex,
  )} to ${String(house.batchEndIndex)}`;
}

export type RelayIntent = {
  idempotencyKey: string;
  action: ObserverStepKind;
  roundId: bigint | null;
  player: string | null;
  payload: Record<string, unknown>;
  reason: string;
};

/** Whether a seed batch holds the leaf for a given round index. */
export function coversIndex(candidate: SeedCandidate, roundId: bigint): boolean {
  return roundId >= candidate.startIndex && roundId < candidate.startIndex + candidate.leafCount;
}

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
    // No complete_round here. It requires the round to still be the house's active
    // round, so once the house has released it the instruction is refused with
    // ActiveRoundMismatch. Planning it anyway meant a doomed instruction was enqueued
    // on every poll for every round the house had already cleared, each one paying a
    // fee to be rejected.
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
      // No complete_round here, and there never should be. It requires the round to
      // still be the house's active round, and every terminal path in the program
      // releases that itself: finalize releases it when the round has no bets, the
      // last settle_cashout releases it when they settle, and expire releases it once
      // nothing is left. So by the time a relayer got round to it the round would
      // already be released and the instruction refused with ActiveRoundMismatch. It
      // exists for a manual recovery, not for this observer to race.
      return steps;
    }
    case "Expired": {
      steps.push(...refundSteps(round, bets, "the round expired"));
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
  onReject?: (reason: string) => void,
): Promise<RelayIntent | null> {
  const roundId = step.roundId;
  switch (step.kind) {
    case "initialize_seed_batch": {
      const candidate = await seed();
      if (candidate === null) {
        onReject?.("the seed source has no candidate for this batch");
        return null;
      }
      if (view.house !== null && candidate.startIndex !== view.house.batchNextIndex) {
        onReject?.(
          `the seed batch starts at ${candidate.startIndex} but the house cursor is at ${view.house.batchNextIndex}`,
        );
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
      if (candidate === null) {
        onReject?.("the seed source has no candidate for this cursor");
        return null;
      }
      // The round must fall inside the candidate's batch, not sit exactly at its
      // start index.
      //
      // Comparing the batch's start index against the house's cursor is only correct
      // for initialize_seed_batch, where the program insists the start index is the
      // cursor. Applied to a round it refused every round after the first: the
      // candidate starts at 14, the cursor advances to 15, and the two are never
      // equal again. The stack committed one round and then reported itself blocked
      // forever, blaming a seed batch that could serve the round perfectly well.
      if (view.house !== null && !coversIndex(candidate, roundId)) {
        onReject?.(
          `round ${roundId} is outside the seed batch, which covers ${candidate.startIndex} to ${
            candidate.startIndex + candidate.leafCount - 1n
          }`,
        );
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
      if (candidate === null) {
        // Usually the spent batch: a round committed from the last leaf of a batch has
        // no leaf left to read once the batch is re-initialized past it, so its seed is
        // gone for good and the round can only expire. Saying so is the difference
        // between an operator knowing the round is stranded and not knowing why nothing
        // is happening to it.
        onReject?.(
          `the local seed batch no longer holds the leaf for round ${roundId}, so its seed cannot be revealed`,
        );
        return null;
      }
      const commitment = view.round?.seedCommitment;
      if (commitment === undefined) {
        onReject?.(`round ${roundId} has no committed seed to reveal`);
        return null;
      }
      if (candidate.preimage.length !== 32) {
        onReject?.("the local seed for this round is not 32 bytes");
        return null;
      }
      // sha256 of the seed, not the merkle leaf hash of it.
      //
      // A round commits sha256(seed) as its seed commitment. The program checks the
      // reveal with seed_commitment(&seed) == committed_seed_commitment and separately
      // feeds that same commitment into verify_merkle_chain, which applies the leaf
      // hash internally. Hashing twice here produced a value that can never equal the
      // committed one, so every reveal was refused and every round this engine opened
      // expired without ever revealing a crash point.
      const revealed = seedCommitment(candidate.preimage);
      if (Buffer.from(revealed).equals(Buffer.from(commitment)) === false) {
        // Reached only after the whole batch was searched for this round's commitment,
        // so the seed really is not in the file this engine is reading. Saying that is
        // what tells an operator the difference between a recoverable alignment problem
        // and a batch that has rotated past the round.
        onReject?.(
          `no leaf in the local seed batch matches the seed round ${roundId} committed, so its seed cannot be revealed`,
        );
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

/**
 * True when a failure is the endpoint refusing our rate rather than the chain misbehaving.
 *
 * The distinction decides whether to back off. A throttle is resolved by waiting, while a
 * rejected or malformed request will fail identically at any interval and only deserves to
 * be retried on the normal schedule where a read failure always is.
 */
export function isThrottleError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b429\b|too many requests|rate limit/i.test(message);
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
  /**
   * Steps the relayer itself refused, learned by asking it rather than by observing them.
   *
   * The observer only knows what it could not do itself. Once it has handed a step over,
   * the chain's answer to that step is the relayer's business, and a step the relayer
   * rejected left the engine reporting nothing at all: healthy observer, no blockage, no
   * round moving. That is how a spent fee payer took the house down silently, because the
   * engine had asked for a round once and never heard back, and had no way to ask again.
   */
  private relayBlockages: ObserverBlockage[] = [];
  /**
   * Keys planned on the most recent poll.
   *
   * This, and not what has been enqueued, is what says whether a step is still needed.
   * The two differ exactly when a step is not being sent: an enqueue that is refused, or
   * one already made, leaves the house needing a step nobody is retrying. Matching against
   * what was sent therefore reports nothing at the exact moment a blockage exists.
   */
  private plannedKeys: ReadonlySet<string> = new Set();

  /** Replaces the relayer-sourced blockages. Called from outside on a timer. */
  setRelayBlockages(entries: ObserverBlockage[]): void {
    this.relayBlockages = entries;
  }
  private readonly publish: (view: ChainView) => void;
  /**
   * Keys already handed to the relayer, so a poll that plans the same step again does not
   * post it again. Bounded, because this used to only ever grow and the engine is a long
   * lived process: rounds produce several keys each, so it leaked roughly a megabyte an
   * hour for as long as the stack ran.
   *
   * Dropping the oldest key is safe because this is an optimization and not the
   * guarantee. The relayer enforces idempotency on the key itself, so a key that leaves
   * here costs at most one redundant enqueue that the relayer recognizes and ignores, and
   * the engine only ever plans steps for rounds near the tip, so a key old enough to be
   * evicted is never consulted again anyway. A Set preserves insertion order, which is
   * what makes the oldest key the first one.
   */
  private readonly enqueued = new Set<string>();

  private static readonly MAX_ENQUEUED_KEYS = 4096;

  /** The keys the last poll planned, which is what the relayer probe matches against. */
  plannedStepKeys(): ReadonlySet<string> {
    return this.plannedKeys;
  }

  /** Test seam: the retained keys, so the bound can be asserted rather than assumed. */
  enqueuedKeys(): string[] {
    return [...this.enqueued];
  }

  rememberEnqueued(key: string): void {
    this.enqueued.add(key);
    while (this.enqueued.size > EngineChainObserver.MAX_ENQUEUED_KEYS) {
      const oldest = this.enqueued.values().next();
      if (oldest.done === true) break;
      this.enqueued.delete(oldest.value);
    }
  }
  private abortController: AbortController | null = null;
  /**
   * Consecutive failed polls, and when the last throttle happened.
   *
   * A throttled endpoint is answered by polling it less, not by asking again on the same
   * schedule. Retrying a 429 every second does not get under the limit any sooner, it just
   * keeps the account throttled, and it left the engine logging the same failure forever
   * with health still reporting ok, which is a chain that looks fine and is not.
   */
  private consecutivePollFailures = 0;
  private lastThrottle: { message: string; atMs: number } | null = null;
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
    return [...this.lastBlocked, ...this.relayBlockages];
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
    const planned = new Set<string>();
    for (const step of steps) {
      planned.add(`${step.kind}:${step.roundId === null ? "" : step.roundId.toString()}`);
    }
    this.plannedKeys = planned;
    for (const step of steps) {
      let rejected: string | null = null;
      const intent = await materializeIntent(step, view, this.seed, (reason) => {
        rejected = reason;
      });
      if (intent === null) {
        // A step the chain needs and this engine cannot perform. It used to be
        // dropped without a word, every second, forever: the observer stayed
        // healthy, the stream stayed live, the round never advanced, and nothing
        // anywhere said why. A stall that looks like idleness is the worst kind to
        // debug, so the reason is recorded and reported instead.
        // The reason comes from the code that refused, not from a guess made here.
        // The guess was wrong once already: it blamed the seed batch for a check
        // that was comparing the wrong two numbers, which sent the reader after the
        // wrong file entirely.
        blocked.push({
          step: step.kind,
          roundId: step.roundId === null ? null : step.roundId.toString(),
          reason: rejected ?? "the step could not be turned into an action",
          batch: describeBatch(view),
        });
        continue;
      }
      if (this.enqueued.has(intent.idempotencyKey)) continue;
      await this.enqueue(intent);
      this.rememberEnqueued(intent.idempotencyKey);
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
          this.consecutivePollFailures = 0;
        } catch (error) {
          this.consecutivePollFailures += 1;
          // Set or cleared every failure, so the backoff describes the streak happening
          // now. Left sticky, one throttle would keep doubling the delay for every
          // unrelated error that followed it, slowing a stream that had already recovered
          // for a reason waiting cannot fix.
          this.lastThrottle = isThrottleError(error)
            ? { message: error instanceof Error ? error.message : String(error), atMs: Date.now() }
            : null;
          this.onError(error);
        }
        try {
          await this.sleep(this.pollBackoffMs(), controller.signal);
        } catch {
          return;
        }
      }
    })();
  }

  /**
   * How long to wait before the next poll.
   *
   * Only a throttle backs off, and only for as long as the throttling lasts: an ordinary
   * read failure keeps its interval, because a transient error on a healthy endpoint
   * should not slow the stream down for everyone else. The delay doubles per consecutive
   * throttle up to half a minute, which is enough to stop holding an account over the
   * limit and short enough that recovery is not a long wait.
   */
  private pollBackoffMs(): number {
    if (this.consecutivePollFailures === 0 || this.lastThrottle === null) {
      return this.pollIntervalMs;
    }
    const exponent = Math.min(this.consecutivePollFailures - 1, 5);
    return Math.min(this.pollIntervalMs * 2 ** exponent, 30_000);
  }

  /** What health reports, so a read-only app has an explanation rather than a mystery. */
  throttleState(): { throttled: boolean; message: string | null; consecutiveFailures: number } {
    const recent = this.lastThrottle !== null && Date.now() - this.lastThrottle.atMs < 60_000;
    return {
      throttled: recent,
      message: recent ? (this.lastThrottle?.message ?? null) : null,
      consecutiveFailures: this.consecutivePollFailures,
    };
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

/**
 * Finds the offset in the batch whose commitment is the one a round committed to, or
 * null when the batch does not hold it.
 *
 * Sequential on purpose. It reads 32 bytes and hashes once per leaf, it only runs when
 * the expected leaf turned out to be the wrong one, and the alternative, reading every
 * commitment in parallel, would be a thousand reads to answer a question that is
 * almost always a yes or a no on the first few.
 */
async function findLeafOffsetByCommitment(
  options: SeedSourceOptions,
  wanted: Uint8Array,
): Promise<bigint | null> {
  for (let offset = 0n; offset < options.leafCount; offset += 1n) {
    const commitment = await options.readCommitment(offset);
    if (Buffer.from(commitment).equals(Buffer.from(wanted))) return offset;
  }
  return null;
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
    // Which leaf to read depends on whether the caller is asking about a specific
    // round or about the batch as a whole.
    //
    // A round that already consumed a leaf must be served that round's own leaf. A
    // round is committed at index N and the cursor moves to N+1, so reading the cursor
    // returns the neighbouring leaf: the reveal is refused and the round expires
    // unrevealed, and the reconciler starts a round that the chain has already
    // finished using the wrong seed entirely.
    //
    // The batch itself is different. Re-initializing it after the last leaf was spent
    // wants the whole batch, and the round left over from the previous batch is not
    // in the new batch's range at all, so the cursor path is used there. Preferring
    // the round's leaf only when it is actually inside this batch covers both.
    const inRange = (value: bigint): boolean =>
      value >= options.startIndex && value < options.startIndex + options.leafCount;
    const cursorIndex = house.batchInitialized ? house.batchNextIndex : house.batchEndIndex;
    const roundIndex = round === null ? null : house.batchStartIndex + round.merkleLeafIndex;
    const index = roundIndex !== null && inRange(roundIndex) ? roundIndex : cursorIndex;
    if (!inRange(index)) {
      return null;
    }
    const readAt = async (leafOffset: bigint) => {
      const [readCommitment, preimage, proof, root] = await Promise.all([
        options.readCommitment(leafOffset),
        options.readSeed(leafOffset),
        options.readProof(leafOffset),
        options.readRoot(),
      ]);
      return { commitment: readCommitment, preimage, proof, root };
    };

    let candidate = await readAt(index - options.startIndex);
    const wanted =
      round?.state === "AwaitingFinalization" ? round.seedCommitment : candidate.commitment;
    if (Buffer.from(wanted).equals(Buffer.from(candidate.commitment)) === false) {
      // The leaf this round should have used is not the leaf at that index. Searching the
      // batch for the commitment the round actually made turns a dead end into a
      // recovery, and it matters most exactly when the engine has just restarted.
      //
      // Leaf alignment is per process state, so an engine that starts fresh partway
      // through a batch reads the wrong leaf for a round committed by the instance
      // before it. Without this the round is reported as unable to reveal and can only
      // expire, even though its seed is sitting in the batch all along, which is a
      // stranded house and a lost round caused by nothing more than a restart.
      const recovered = await findLeafOffsetByCommitment(options, wanted);
      if (recovered === null) return null;
      candidate = await readAt(recovered);
      if (Buffer.from(wanted).equals(Buffer.from(candidate.commitment)) === false) {
        return null;
      }
    }
    const { commitment, preimage, proof, root } = candidate;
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
