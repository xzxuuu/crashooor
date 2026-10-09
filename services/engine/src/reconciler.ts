import type { DecodedGameRound } from "@crashooor/chain";
import type { ChainView } from "./observer";
import type { EngineRound, FinalizationObservation, ObservedBet, RoundController } from "./state";

export type CommitInput = Parameters<RoundController["commit"]>[0];

export type ReconcilerRuntime = {
  commitRound: (input: CommitInput) => EngineRound;
  startRound: (seed: Uint8Array, startServerTimeMs?: number) => EngineRound;
  requestFinalization: (atMs?: number) => EngineRound | null;
  confirmFinalizedFromChain: (observation: FinalizationObservation) => EngineRound;
  applyObservedBets: (bets: readonly ObservedBet[]) => EngineRound | null;
  settleRound: () => EngineRound | null;
  /**
   * Moves the round to expired so refunds become possible. Only reachable once
   * the chain says the round expired, and the controller still refuses before
   * the finalization deadline.
   */
  expireRound: (atMs?: number) => EngineRound;
  refundBet: (stakeLamports: bigint, reservedPayoutLamports: bigint) => void;
  abandonRound: (roundId: bigint) => boolean;
  current: EngineRound | null;
};

export type ReconcileStep =
  | "committed"
  | "started"
  | "finalization_requested"
  | "awaiting_seed"
  | "awaiting_finalization"
  | "awaiting_evidence"
  | "finalized"
  | "settled"
  | "expired"
  | "refunded"
  | "superseded"
  | "failed"
  | "ignored";

export type ReconcileOutcome = {
  steps: ReconcileStep[];
  roundId: bigint | null;
};

export type ReconcilerDependencies = {
  runtime: ReconcilerRuntime;
  read: () => Promise<ChainView>;
  finalizationEvidence: (roundId: bigint) => Promise<FinalizationObservation | null>;
  /**
   * Read a round's account by id, or null when it does not exist.
   *
   * A read of the chain only returns the active round, so once the house clears it
   * nothing else says how the round that just finished ended. Deriving that from a
   * remembered observation instead means depending on having polled at the right
   * moment during a window a few seconds wide, which is why reveals were being missed.
   */
  readRoundById?: (roundId: bigint) => Promise<DecodedGameRound | null>;
  /**
   * Read a round's bets by id.
   *
   * Needed for the same reason as readRoundById, and with the same window: a chain read
   * only returns the bets of the active round, so a round that has just been superseded
   * can only be seen by asking for its bets directly. Without this the engine drops a
   * round whose bets it had counted but never saw resolve, which leaves its settled count
   * at zero and its payout reserve held, for a round the chain had already settled.
   */
  readBetsByRoundId?: (roundId: bigint) => Promise<ObservedBet[]>;
  seed?: (commitment: Uint8Array) => Uint8Array | null;
  now?: () => number;
};

const TERMINAL_BET_STATUSES = new Set(["Lost", "Paid", "Refunded"]);

function allBetsTerminal(view: ChainView): boolean {
  return view.bets.every((bet) => TERMINAL_BET_STATUSES.has(bet.status));
}

function allBetsSettled(round: EngineRound): boolean {
  return round.settledBets + round.refundedBets === round.betCount;
}

/**
 * Drives the engine's round state from chain truth. The engine never infers a
 * reveal: it only marks a round finalized once the relayer reports that the
 * finalize transaction reached the cluster, and the transition is a no-op when
 * the runtime already reflects the snapshot.
 */
export class ChainReconciler {
  private readonly runtime: ReconcilerRuntime;
  private readonly read: ReconcilerDependencies["read"];
  private readonly evidence: ReconcilerDependencies["finalizationEvidence"];
  private readonly seedFor: NonNullable<ReconcilerDependencies["seed"]>;
  private readonly readRoundById: NonNullable<ReconcilerDependencies["readRoundById"]>;
  private readonly readBetsByRoundId: NonNullable<ReconcilerDependencies["readBetsByRoundId"]>;
  private readonly now: () => number;
  private lastOutcome: ReconcileOutcome = { steps: ["ignored"], roundId: null };
  private readonly recentOutcomes: ReconcileOutcome[] = [];

  constructor(dependencies: ReconcilerDependencies) {
    this.runtime = dependencies.runtime;
    this.read = dependencies.read;
    this.evidence = dependencies.finalizationEvidence;
    this.seedFor = dependencies.seed ?? (() => null);
    this.readRoundById = dependencies.readRoundById ?? (async () => null);
    this.readBetsByRoundId = dependencies.readBetsByRoundId ?? (async () => []);
    this.now = dependencies.now ?? Date.now;
  }

  async reconcile(): Promise<ReconcileOutcome> {
    return this.reconcileFrom(await this.read());
  }

  /**
   * Reconcile against a view that has already been read.
   *
   * The observer polls the chain on a timer and already hands its read to the
   * publisher. Reading it again here doubled the request rate for the same facts,
   * which on a rate limited public endpoint was the difference between reconciling
   * and being throttled into failing every second.
   */
  /**
   * What the last reconcile did, in the order it decided things.
   *
   * Reconciling reports the same success whether it advanced the round or decided
   * there was nothing to do, so a round that never confirmed was indistinguishable
   * from one that needed no confirmation. These steps name the stage it stopped at.
   */
  get outcome(): ReconcileOutcome {
    return this.lastOutcome;
  }

  /** The last few distinct outcomes, oldest first. */
  get history(): readonly ReconcileOutcome[] {
    return this.recentOutcomes;
  }

  async reconcileFrom(view: ChainView): Promise<ReconcileOutcome> {
    try {
      // The returned outcome is recorded, not a shared accumulator: most paths here
      // return their own step list, so an accumulator would report "did nothing" for
      // decisions that were in fact made.
      const outcome = await this.apply(view);
      this.lastOutcome = outcome;
      // Kept for a moment rather than only the last one: the interesting decisions, such
      // as resolving a round being superseded, happen between polls, so reporting only
      // the newest outcome loses exactly the ones worth looking at.
      const signature = `${outcome.roundId ?? "-"}:${outcome.steps.join(",")}`;
      const previous = this.recentOutcomes.at(-1);
      if (
        previous === undefined ||
        `${previous.roundId ?? "-"}:${previous.steps.join(",")}` !== signature
      ) {
        this.recentOutcomes.push(outcome);
        while (this.recentOutcomes.length > 24) this.recentOutcomes.shift();
      }
      return outcome;
    } catch (error) {
      this.lastOutcome = { steps: ["failed"], roundId: view.round?.roundId ?? null };
      throw error;
    }
  }

  /**
   * Settle a round the chain has already moved past, so its outcome is not lost.
   *
   * A round the chain revealed is confirmed from the same evidence the in place path
   * uses, which is what broadcasts the reveal. A round that was never revealed is
   * reported as such, and left to the chain, rather than being given an outcome.
   */
  private async resolveSuperseded(held: EngineRound, steps: ReconcileStep[]): Promise<void> {
    const onChain = await this.readRoundById(held.roundId);
    const seen = onChain === null ? null : String(onChain.state);
    if (seen !== "Finalized" && seen !== "Completed") {
      steps.push(seen === "Expired" ? "expired" : "ignored");
      return;
    }
    if (held.phase !== "awaiting_finalization" || !held.finalizationRequested) {
      // The chain revealed it but this engine never got as far as asking to, so there
      // is no local finalization to confirm. Saying so beats confirming a round that
      // never asked, which the controller rejects.
      steps.push("awaiting_finalization");
      return;
    }
    const observation = await this.evidence(held.roundId);
    if (observation === null) {
      steps.push("awaiting_evidence");
      return;
    }
    this.runtime.confirmFinalizedFromChain(observation);
    steps.push("finalized");
  }

  /**
   * Settle a round that is about to be dropped with bets it never saw resolve.
   *
   * The observer only ever reads the bets of the active round, so the chain's settlement
   * of a round has to land in one of the polls that fall inside the window between the
   * round settling and the house pointing at the next one. That window is seconds wide
   * and a poll can miss it, and when it does the round is dropped still holding its
   * reserve, with a settled count of zero, for a round the chain had already paid out.
   * Reading the bets by id before dropping it closes that window: the counters are taken
   * from the chain rather than from having polled at the right moment.
   */
  private async resolveDroppedSettlement(held: EngineRound, steps: ReconcileStep[]): Promise<void> {
    // Only a round whose outcome is fixed can fold settlement in. A round still awaiting
    // its own finalization has no chain outcome to read yet, and calling this before it is
    // finalized would do nothing at all.
    if (held.phase !== "finalized" && held.phase !== "settling") return;
    if (allBetsSettled(held)) return;
    const bets = await this.readBetsByRoundId(held.roundId).catch(() => []);
    if (bets.length === 0) return;
    const terminal = bets.filter((bet) => TERMINAL_BET_STATUSES.has(bet.status));
    if (terminal.length === 0) return;
    this.runtime.applyObservedBets(terminal);
    const current = this.runtime.current;
    if (current === null || !allBetsSettled(current)) return;
    this.runtime.settleRound();
    steps.push("settled");
  }

  private async apply(view: ChainView): Promise<ReconcileOutcome> {
    const steps: ReconcileStep[] = [];
    const house = view.house;
    const round = view.round;
    if (house === null || round === null || !house.hasActiveRound) {
      return { steps: ["ignored"], roundId: round?.roundId ?? null };
    }
    if (round.roundId !== house.activeRoundId) {
      return { steps: ["ignored"], roundId: round.roundId };
    }

    let current = this.runtime.current;
    if (current !== null && current.roundId !== round.roundId) {
      // Before dropping a round the chain has moved past, resolve how it ended.
      //
      // The chain's active round is the only one this method looks at, and the observer
      // commits the next round as soon as the current one settles. So a round that was
      // finalized on chain could have its whole finalized window skipped between polls:
      // the round this engine was still holding was simply abandoned, never confirmed,
      // and so no round_finalized was ever broadcast and no reveal ever reached the
      // stream for a round the chain had genuinely revealed.
      //
      // Resolving it here, while the previous round is still known, is the only place
      // that has both the round being dropped and the evidence that it landed.
      if (!["settled", "expired", "finalized", "settling"].includes(current.phase)) {
        await this.resolveSuperseded(current, steps);
      }
      // Whether the round was already confirmed finalized or resolveSuperseded just
      // confirmed it, a round about to be dropped with bets it never saw resolve has to
      // take those counters from the chain first. Rounds routinely never show a finalized
      // phase at all: the poll interval is longer than the window between the chain
      // settling a round and the house pointing at the next one.
      const dropped = this.runtime.current ?? current;
      if (current.roundId !== round.roundId && !allBetsSettled(dropped)) {
        await this.resolveDroppedSettlement(dropped, steps);
      }
    }
    if (current === null || current.roundId !== round.roundId) {
      // The chain's active round is not the one this engine holds, so the local round
      // is over whether or not the controller got to a terminal phase for it. The
      // earlier guard here refused to move until the local round settled, which is
      // unreachable: only the round the controller already holds is ever advanced, so
      // an engine that adopted a round late, or restarted in the middle of one, sat
      // on it forever while the chain ran ahead. It showed a betting phase for a
      // round that had already finished, with no error anywhere.
      if (current !== null && !["settled", "expired"].includes(current.phase)) {
        if (this.runtime.abandonRound(current.roundId)) steps.push("superseded");
      }
      this.runtime.commitRound({
        roundId: round.roundId,
        seedCommitment: round.seedCommitment,
        merkleRoot: round.merkleRoot,
        merkleDepth: round.merkleDepth,
        merkleTreeSize: round.merkleTreeSize,
        payoutCapLamports: round.payoutCapLamports,
        merkleProof: round.merkleSiblings.slice(0, round.merkleDepth),
        merkleLeafIndex: round.merkleLeafIndex,
      });
      steps.push("committed");
      current = this.runtime.current;
    }

    if (current === null) {
      return { steps, roundId: round.roundId };
    }

    // Fold the chain's bets into the round before anything reads its counters. The round's
    // own bet count, staked total and reserved payout are published to every client, and
    // without this they were zero for every round the engine ever ran.
    if (
      current.phase !== "finalized" &&
      current.phase !== "settling" &&
      current.phase !== "settled"
    ) {
      current = this.runtime.applyObservedBets(view.bets) ?? current;
    }

    if (current.phase === "betting") {
      if (round.state === "Betting") {
        return { steps: [...steps, "ignored"], roundId: round.roundId };
      }
      const seed = this.seedFor(round.seedCommitment);
      if (seed === null) {
        return { steps: [...steps, "awaiting_seed"], roundId: round.roundId };
      }
      this.runtime.startRound(seed, Number(round.bettingEndsAt) * 1000);
      steps.push("started");
      current = this.runtime.current ?? current;
    }

    // A round the chain expired can never be finalized, so the engine has to
    // follow it into the expired phase or its locked stake and reserved payout
    // stay held forever: refundBet refuses unless the phase is already expired,
    // and nothing below reaches it. Refunds go one bet at a time, each only
    // after the chain shows that bet still pending.
    if (round.state === "Expired" && current.phase !== "expired") {
      try {
        this.runtime.expireRound(this.now());
        steps.push("expired");
        current = this.runtime.current ?? current;
      } catch {
        steps.push("awaiting_finalization");
        return { steps, roundId: round.roundId };
      }
    }

    if (current.phase === "expired") {
      const pending = view.bets.find((bet) => bet.status === "Pending");
      if (pending === undefined) {
        if (steps.length === 0) steps.push("ignored");
        return { steps, roundId: round.roundId };
      }
      // The chain view can lag the engine, and the controller refuses a refund
      // once every bet is terminal. That is the engine being more up to date than
      // our snapshot, not an error worth throwing on, so report it and wait for
      // the view to catch up rather than crashing the reconcile loop.
      try {
        this.runtime.refundBet(pending.stakeLamports, pending.maxPayoutLamports);
        steps.push("refunded");
      } catch {
        steps.push("awaiting_finalization");
      }
      return { steps, roundId: round.roundId };
    }

    if (current.phase === "running") {
      try {
        this.runtime.requestFinalization(this.now());
        steps.push("finalization_requested");
        current = this.runtime.current ?? current;
      } catch {
        steps.push("awaiting_finalization");
        return { steps, roundId: round.roundId };
      }
      // A request that did not take is not a request that was made.
      //
      // The runtime swallows why it could not request and returns null, so the round
      // stays running. Continuing past that point meant confirming a finalization this
      // round had never asked for, which the controller rejects, so every poll threw
      // "round finalization was not requested" and no round was ever confirmed: no
      // round_finalized was broadcast, so no reveal ever reached the stream even
      // though the chain had finalized it.
      if (current.phase !== "awaiting_finalization") {
        steps.push("awaiting_finalization");
        return { steps, roundId: round.roundId };
      }
    }

    if (round.state !== "Finalized" && round.state !== "Completed") {
      steps.push("awaiting_finalization");
      return { steps, roundId: round.roundId };
    }

    const finalized = ["finalized", "settling", "settled"].includes(current.phase);
    if (!finalized) {
      const observation = await this.evidence(round.roundId);
      if (observation === null) {
        steps.push("awaiting_evidence");
        return { steps, roundId: round.roundId };
      }
      this.runtime.confirmFinalizedFromChain(observation);
      steps.push("finalized");
      current = this.runtime.current ?? current;
    }

    if (allBetsTerminal(view) && current.phase === "finalized") {
      this.runtime.settleRound();
      steps.push("settled");
    }
    return { steps, roundId: round.roundId };
  }
}
