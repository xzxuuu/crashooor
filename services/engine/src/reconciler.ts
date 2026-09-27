import type { ChainView } from "./observer";
import type { EngineRound, FinalizationObservation, RoundController } from "./state";

export type CommitInput = Parameters<RoundController["commit"]>[0];

export type ReconcilerRuntime = {
  commitRound: (input: CommitInput) => EngineRound;
  startRound: (seed: Uint8Array, startServerTimeMs?: number) => EngineRound;
  requestFinalization: (atMs?: number) => EngineRound | null;
  confirmFinalizedFromChain: (observation: FinalizationObservation) => EngineRound;
  settleRound: () => EngineRound | null;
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
  | "ignored";

export type ReconcileOutcome = {
  steps: ReconcileStep[];
  roundId: bigint | null;
};

export type ReconcilerDependencies = {
  runtime: ReconcilerRuntime;
  read: () => Promise<ChainView>;
  finalizationEvidence: (roundId: bigint) => Promise<FinalizationObservation | null>;
  seed?: (commitment: Uint8Array) => Uint8Array | null;
  now?: () => number;
};

const TERMINAL_BET_STATUSES = new Set(["Lost", "Paid", "Refunded"]);

function allBetsTerminal(view: ChainView): boolean {
  return view.bets.every((bet) => TERMINAL_BET_STATUSES.has(bet.status));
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
  private readonly now: () => number;

  constructor(dependencies: ReconcilerDependencies) {
    this.runtime = dependencies.runtime;
    this.read = dependencies.read;
    this.evidence = dependencies.finalizationEvidence;
    this.seedFor = dependencies.seed ?? (() => null);
    this.now = dependencies.now ?? Date.now;
  }

  async reconcile(): Promise<ReconcileOutcome> {
    const view = await this.read();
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
    if (current === null || current.roundId !== round.roundId) {
      if (current !== null && !["settled", "expired"].includes(current.phase)) {
        return { steps: ["ignored"], roundId: round.roundId };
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

    if (current.phase === "running") {
      try {
        this.runtime.requestFinalization(this.now());
        steps.push("finalization_requested");
        current = this.runtime.current ?? current;
      } catch {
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
