import type { DecodedUserBet } from "@crashooor/chain";
import {
  BPS_DENOMINATOR,
  bytesEqual,
  CURVE_RATE_PER_SECOND,
  curveBps,
  deriveOutcome,
  type GameOutcome,
  MAX_AUTO_CASHOUT_BPS,
  MAX_CRASH_BPS,
  MAX_MERKLE_DEPTH,
  type MerkleProof,
  MIN_AUTO_CASHOUT_BPS,
  seedCommitment,
  TICK_PERIOD_MS,
  verifyMerkleProof,
} from "@crashooor/protocol";

export type EngineRoundPhase =
  | "betting"
  | "running"
  | "awaiting_finalization"
  | "finalized"
  | "settling"
  | "settled"
  | "expired";

export type EngineRound = {
  roundId: bigint;
  phase: EngineRoundPhase;
  seedCommitment: Uint8Array;
  merkleRoot: Uint8Array;
  merkleDepth: number;
  merkleTreeSize: bigint;
  startServerTimeMs: number | null;
  expirationDeadlineMs: number | null;
  finalizationRequested: boolean;
  finalizationRequestedAtMs: number | null;
  crashBps: bigint | null;
  instantCrash: boolean | null;
  crashTimeMillis: bigint | null;
  payoutCapLamports: bigint;
  totalStakeLamports: bigint;
  reservedPayoutLamports: bigint;
  actualPayoutLamports: bigint;
  betCount: bigint;
  housePnlLamports: bigint;
  settledBets: bigint;
  refundedBets: bigint;
  finalizedAtMs: number | null;
};

export type TickProjection = {
  roundId: bigint;
  tick: number;
  elapsedMs: number;
  multiplierBps: bigint;
  curveRate: number;
  tickPeriodMs: number;
  shouldFinalize: boolean;
  finalizationRequired: boolean;
};

export type FinalizationObservation = {
  roundId: bigint;
  instruction: "finalize_round";
  status: "confirmed" | "finalized";
  signature: string;
  observedAtMs?: number;
};

type InternalRound = EngineRound & { outcome: GameOutcome | null };

export type RoundControllerOptions = {
  now?: () => number;
  outcome?: (seed: Uint8Array, roundId: bigint) => GameOutcome;
  requireMerkleProof?: boolean;
};

/**
 * The fields the engine needs from a bet the chain reports. Everything else about the
 * account is irrelevant to the engine's own counters, and naming them once keeps the
 * controller, the runtime and the reconciler from drifting apart on what "a bet" means.
 */
export type ObservedBet = Pick<
  DecodedUserBet,
  "roundId" | "player" | "stakeLamports" | "autoCashoutBps" | "status" | "maxPayoutLamports"
>;

export class RoundController {
  private readonly now: () => number;
  private readonly derive: (seed: Uint8Array, roundId: bigint) => GameOutcome;
  private readonly requireMerkleProof: boolean;
  private round: InternalRound | null = null;
  private bankroll = {
    vaultLamports: 0n,
    hsolSupplyLamports: 0n,
    /**
     * The slot the vault balance above was observed at, or null when the numbers
     * have not been read from the chain yet.
     *
     * It is null rather than zero on purpose: a slot of zero is not a slot, and the
     * web app shows the slot beside every bankroll figure, so a fabricated one would
     * read as a real observation at the start of the chain.
     */
    observedSlotLamports: null as bigint | null,
    /**
     * Whether the figures above came from a real chain read.
     *
     * They start at zero, and zero is a real balance, so the numbers alone cannot
     * tell a house that has been read and is empty from one that has never been
     * read at all. Reporting the second as the first is how a fresh engine claimed
     * an emptied house, so these flags carry the difference and the stream publishes
     * null rather than a number it does not have.
     */
    vaultObserved: false,
    supplyObserved: false,
    lockedLamports: 0n,
    reservedPayoutLamports: 0n,
    totalDepositedLamports: 0n,
    totalStakeLamports: 0n,
    totalPaidLamports: 0n,
    totalRefundedLamports: 0n,
    housePnlLamports: 0n,
  };

  constructor(options: RoundControllerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.derive = options.outcome ?? deriveOutcome;
    this.requireMerkleProof = options.requireMerkleProof ?? true;
  }

  get current(): EngineRound | null {
    return this.round ? this.snapshotRound() : null;
  }

  get bankrollProjection(): typeof this.bankroll {
    return { ...this.bankroll };
  }

  /**
   * Drop a held round the chain has already moved past.
   *
   * commit() refuses while a round is live, which is right, but it left the engine no
   * way to catch up after adopting a round late or restarting in the middle of one:
   * the chain would be several rounds ahead and the controller still holding the
   * first of them, unable to move. The chain's active round is authoritative, so the
   * held round is discarded when the id matches and the caller commits the current
   * one. Returns whether anything was actually dropped, so a stale caller cannot
   * discard a round it is no longer tracking.
   */
  abandon(roundId: bigint): boolean {
    if (this.round === null || this.round.roundId !== roundId) return false;
    this.round = null;
    return true;
  }

  commit(input: {
    roundId: bigint;
    seedCommitment: Uint8Array;
    merkleRoot: Uint8Array;
    merkleDepth: number;
    merkleTreeSize: bigint;
    payoutCapLamports: bigint;
    expirationDeadlineMs?: number | null;
    merkleProof?: MerkleProof;
    merkleLeafIndex?: bigint | number;
  }): EngineRound {
    if (this.round && !["settled", "expired"].includes(this.round.phase)) {
      throw new Error("an active round already exists");
    }
    if (input.roundId < 0n || input.payoutCapLamports < 0n) {
      throw new Error("round id and payout cap must not be negative");
    }
    if (
      input.expirationDeadlineMs !== undefined &&
      input.expirationDeadlineMs !== null &&
      !Number.isSafeInteger(input.expirationDeadlineMs)
    ) {
      throw new Error("expiration deadline must be a safe integer");
    }
    if (input.seedCommitment.length !== 32 || input.merkleRoot.length !== 32) {
      throw new Error("round commitments must be 32 bytes");
    }
    if (
      !Number.isInteger(input.merkleDepth) ||
      input.merkleDepth < 0 ||
      input.merkleDepth > MAX_MERKLE_DEPTH ||
      input.merkleTreeSize !== 1n << BigInt(input.merkleDepth)
    ) {
      throw new Error("invalid round Merkle dimensions");
    }
    if (
      this.requireMerkleProof &&
      (input.merkleProof === undefined || input.merkleLeafIndex === undefined)
    ) {
      throw new Error("an authenticated Merkle proof is required");
    }
    if ((input.merkleProof === undefined) !== (input.merkleLeafIndex === undefined)) {
      throw new Error("Merkle proof and leaf index must be supplied together");
    }
    if (
      input.merkleProof !== undefined &&
      !verifyMerkleProof(
        input.seedCommitment,
        input.merkleProof,
        input.merkleDepth,
        input.merkleLeafIndex as bigint | number,
        input.merkleRoot,
      )
    ) {
      throw new Error("Merkle proof does not match the committed root");
    }
    this.round = {
      roundId: input.roundId,
      phase: "betting",
      seedCommitment: new Uint8Array(input.seedCommitment),
      merkleRoot: new Uint8Array(input.merkleRoot),
      merkleDepth: input.merkleDepth,
      merkleTreeSize: input.merkleTreeSize,
      startServerTimeMs: null,
      expirationDeadlineMs: input.expirationDeadlineMs ?? null,
      finalizationRequested: false,
      finalizationRequestedAtMs: null,
      crashBps: null,
      instantCrash: null,
      crashTimeMillis: null,
      outcome: null,
      payoutCapLamports: input.payoutCapLamports,
      totalStakeLamports: 0n,
      reservedPayoutLamports: 0n,
      actualPayoutLamports: 0n,
      betCount: 0n,
      housePnlLamports: 0n,
      settledBets: 0n,
      refundedBets: 0n,
      finalizedAtMs: null,
    };
    return this.snapshotRound();
  }

  start(seed: Uint8Array, startServerTimeMs = this.now()): TickProjection | null {
    if (this.round?.phase !== "betting") {
      throw new Error("round is not accepting a start");
    }
    if (!bytesEqual(seedCommitment(seed), this.round.seedCommitment)) {
      throw new Error("seed does not match the round commitment");
    }
    const outcome = this.derive(seed, this.round.roundId);
    this.round.phase = "running";
    this.round.startServerTimeMs = startServerTimeMs;
    this.round.outcome = outcome;
    this.round.crashBps = outcome.crashBps;
    this.round.instantCrash = outcome.instantCrash;
    this.round.crashTimeMillis = outcome.crashTimeMillis;
    return this.tick(startServerTimeMs);
  }

  tick(atMs = this.now()): TickProjection | null {
    if (this.round?.phase !== "running" || this.round.startServerTimeMs === null) {
      return null;
    }
    const elapsedMs = Math.max(0, atMs - this.round.startServerTimeMs);
    const tick = Math.floor(elapsedMs / TICK_PERIOD_MS);
    const multiplierBps = curveBps(elapsedMs);
    return {
      roundId: this.round.roundId,
      tick,
      elapsedMs,
      multiplierBps,
      curveRate: CURVE_RATE_PER_SECOND,
      tickPeriodMs: TICK_PERIOD_MS,
      shouldFinalize:
        this.round.crashTimeMillis !== null && elapsedMs >= this.round.crashTimeMillis,
      finalizationRequired:
        this.round.crashTimeMillis !== null && elapsedMs >= this.round.crashTimeMillis,
    };
  }

  requestFinalization(atMs = this.now()): EngineRound | null {
    if (!this.round || this.round.finalizationRequested) return null;
    const projection = this.tick(atMs);
    if (!projection?.shouldFinalize) {
      throw new Error("crash time has not elapsed");
    }
    this.round.phase = "awaiting_finalization";
    this.round.finalizationRequested = true;
    this.round.finalizationRequestedAtMs = atMs;
    return this.snapshotRound();
  }

  confirmFinalizedFromChain(observation: FinalizationObservation): EngineRound {
    if (!this.round) {
      throw new Error("no round exists");
    }
    if (observation.roundId !== this.round.roundId) {
      throw new Error("finalization observation does not match the active round");
    }
    if (
      observation.instruction !== "finalize_round" ||
      observation.status !== "finalized" ||
      typeof observation.signature !== "string" ||
      observation.signature.length === 0
    ) {
      throw new Error("invalid finalization observation");
    }
    if (observation.observedAtMs !== undefined && !Number.isSafeInteger(observation.observedAtMs)) {
      throw new Error("finalization observation time is invalid");
    }
    if (
      this.round.phase === "finalized" ||
      this.round.phase === "settling" ||
      this.round.phase === "settled"
    ) {
      return this.snapshotRound();
    }
    if (!this.round.finalizationRequested || this.round.phase !== "awaiting_finalization") {
      throw new Error("round finalization was not requested");
    }
    if (
      observation.observedAtMs !== undefined &&
      this.round.finalizationRequestedAtMs !== null &&
      observation.observedAtMs < this.round.finalizationRequestedAtMs
    ) {
      throw new Error("finalization observation predates the request");
    }
    this.round.phase = "finalized";
    this.round.finalizedAtMs = observation.observedAtMs ?? this.now();
    this.rememberResult();
    return this.snapshotRound();
  }

  settle(): EngineRound {
    if (this.round?.phase !== "finalized") {
      throw new Error("round is not finalized");
    }
    if (this.round.settledBets + this.round.refundedBets !== this.round.betCount) {
      throw new Error("round has non-terminal bets");
    }
    if (this.round.reservedPayoutLamports !== 0n || this.bankroll.reservedPayoutLamports !== 0n) {
      throw new Error("round has unreleased payout reserves");
    }
    this.round.phase = "settled";
    return this.snapshotRound();
  }

  expire(atMs = this.now(), deadlineMs = this.round?.expirationDeadlineMs ?? null): EngineRound {
    if (!this.round) {
      throw new Error("no round exists");
    }
    if (this.round.phase !== "betting" && this.round.phase !== "running") {
      throw new Error("round cannot expire from its current phase");
    }
    const effectiveDeadlineMs = deadlineMs ?? this.round.expirationDeadlineMs;
    if (effectiveDeadlineMs !== null && !Number.isSafeInteger(effectiveDeadlineMs)) {
      throw new Error("expiration deadline must be a safe integer");
    }
    if (effectiveDeadlineMs !== null && atMs < effectiveDeadlineMs) {
      throw new Error("round expiration deadline has not elapsed");
    }
    this.round.phase = "expired";
    this.round.finalizedAtMs = atMs;
    this.rememberResult();
    return this.snapshotRound();
  }

  /**
   * Folds the bets the chain reports into this round's counters, once each.
   *
   * The controller's bet counters were only ever advanced by applyBet, which nothing in
   * the engine calls: bets are placed by players, not by the engine. So betCount,
   * totalStake and reservedPayout sat at zero for the whole life of every round and were
   * published as though they were real, which is how the live table showed no bets in a
   * round that had one on chain.
   *
   * Separate from applyBet on purpose. That one validates a bet the engine is about to make
   * and asserts the cap, and it is not idempotent, so folding observed bets through it would
   * double count on every poll. This one is keyed by player, so polling the same round a
   * thousand times adds each bet once, and it keeps working after betting closes, since a
   * bet placed in the last seconds before close is still a bet the round has.
   */
  applyObservedBets(
    bets: readonly Pick<
      DecodedUserBet,
      "roundId" | "player" | "stakeLamports" | "autoCashoutBps" | "status" | "maxPayoutLamports"
    >[],
  ): void {
    if (this.round === null) return;
    // A finalized round still has settlements to record, so only the counting loop is
    // skipped here. Returning instead would strand settleObservedBets below, and the round
    // would carry a real bet count with a settled count stuck at zero, which is the exact
    // state the settle guard refuses.
    const outcomeFixed =
      this.round.phase === "finalized" ||
      this.round.phase === "settling" ||
      this.round.phase === "settled";
    for (const bet of outcomeFixed ? [] : bets) {
      if (bet.roundId !== this.round.roundId) continue;
      const key = `${bet.roundId}:${bet.player}`;
      if (this.observedBetKeys.has(key)) continue;
      // Checked for shape as well as for sign. These come from decoding accounts the
      // engine did not write, and one that does not decode cleanly must not take out the
      // reconcile loop with it: the round would stop advancing because a single bet could
      // not be added up.
      if (typeof bet.stakeLamports !== "bigint" || bet.stakeLamports <= 0n) continue;
      if (typeof bet.autoCashoutBps !== "number" || !Number.isFinite(bet.autoCashoutBps)) continue;
      if (bet.autoCashoutBps <= 0) continue;
      this.observedBetKeys.add(key);
      this.round.betCount += 1n;
      this.round.totalStakeLamports += bet.stakeLamports;
      this.round.reservedPayoutLamports +=
        (bet.stakeLamports * BigInt(bet.autoCashoutBps)) / BPS_DENOMINATOR;
    }
    this.settleObservedBets(bets);
  }

  /**
   * Advances the settled and refunded counters from the bets the chain reports.
   *
   * These were only ever moved by a method nothing calls, the same mistake the bet counters
   * were making. It was invisible while betCount was always zero, because a round with no
   * bets trivially satisfied settle(). Making the bet count honest exposed it: with a real
   * betCount and a settledBets stuck at zero, the guard before settling could never pass,
   * so a round that players had bet on could never settle in the engine at all.
   */
  private settleObservedBets(bets: readonly ObservedBet[]): void {
    if (this.round === null) return;
    if (
      this.round.phase !== "finalized" &&
      this.round.phase !== "settling" &&
      this.round.phase !== "expired"
    ) {
      return;
    }
    for (const bet of bets) {
      if (bet.roundId !== this.round.roundId) continue;
      if (bet.status === "Pending" || bet.status === "Won") continue;
      const key = `${bet.roundId}:${bet.player}`;
      if (this.observedSettledKeys.has(key)) continue;
      if (typeof bet.maxPayoutLamports !== "bigint") continue;
      this.observedSettledKeys.add(key);
      // The reserve this bet was holding is released with it. Paid, lost or refunded, the
      // payout will never be claimed against, and leaving it reserved meant the guard
      // before settling could never pass: a round anyone had bet on was refused the same
      // way twice over, once for unsettled counters and once for reserves it had no way to
      // let go of.
      const reserved = (bet.stakeLamports * BigInt(bet.autoCashoutBps)) / BPS_DENOMINATOR;
      this.round.reservedPayoutLamports -=
        this.round.reservedPayoutLamports < reserved ? this.round.reservedPayoutLamports : reserved;
      if (bet.status === "Refunded") {
        this.round.refundedBets += 1n;
        continue;
      }
      this.round.settledBets += 1n;
      if (bet.status === "Paid") {
        this.round.actualPayoutLamports += bet.maxPayoutLamports;
      }
    }
  }

  /**
   * Records a bet the engine itself placed. Nothing in the engine does that, because bets
   * are user-signed, so the path the engine actually runs is applyObservedBets, which folds
   * in the bets the chain reports.
   *
   * Kept because the cap and range checks below are the contract for what a legal bet is,
   * and they are tested. Worth knowing that it mutates the bankroll projection, which is
   * published, and that the bankroll is re-read from the chain every poll, so a call here
   * would be overwritten rather than accumulated.
   */
  applyBet(input: { roundId: bigint; stakeLamports: bigint; autoCashoutBps: bigint }): void {
    if (!this.round || this.round.roundId !== input.roundId || this.round.phase !== "betting") {
      throw new Error("bet does not match the active betting round");
    }
    if (input.roundId < 0n || input.stakeLamports <= 0n) {
      throw new Error("stake and round must be positive");
    }
    if (this.round.payoutCapLamports <= 0n) {
      throw new Error("round payout cap must be positive");
    }
    if (
      input.autoCashoutBps < MIN_AUTO_CASHOUT_BPS ||
      input.autoCashoutBps > MAX_AUTO_CASHOUT_BPS
    ) {
      throw new Error("cashout is outside the supported range");
    }
    const maxPayout = (input.stakeLamports * input.autoCashoutBps) / BPS_DENOMINATOR;
    if (maxPayout <= 0n) {
      throw new Error("cashout reserve must be positive");
    }
    if (
      maxPayout > this.round.payoutCapLamports ||
      this.round.reservedPayoutLamports + maxPayout > this.round.payoutCapLamports
    ) {
      throw new Error("round payout cap exceeded");
    }
    this.round.betCount += 1n;
    this.bankroll.vaultLamports += input.stakeLamports;
    this.round.totalStakeLamports += input.stakeLamports;
    this.round.reservedPayoutLamports += maxPayout;
    this.bankroll.lockedLamports += input.stakeLamports;
    this.bankroll.reservedPayoutLamports += maxPayout;
    this.bankroll.totalStakeLamports += input.stakeLamports;
  }

  applySettlement(input: {
    grossPayoutLamports: bigint;
    stakeLamports: bigint;
    reservedPayoutLamports: bigint;
  }): void;
  /**
   * Records a settlement the engine performed. Nothing does, for the same reason as
   * applyBet: the program settles bets and the engine observes the result. The live path is
   * applyObservedBets, which releases each bet's reserve as it settles.
   */
  applySettlement(
    grossPayoutLamports: bigint,
    stakeLamports: bigint,
    reservedPayoutLamports?: bigint,
  ): void;
  applySettlement(
    inputOrGross:
      | { grossPayoutLamports: bigint; stakeLamports: bigint; reservedPayoutLamports: bigint }
      | bigint,
    stakeLamports?: bigint,
    reservedPayoutLamports?: bigint,
  ): void {
    const settlement =
      typeof inputOrGross === "bigint"
        ? {
            grossPayoutLamports: inputOrGross,
            stakeLamports: stakeLamports ?? 0n,
            reservedPayoutLamports: reservedPayoutLamports ?? stakeLamports ?? 0n,
          }
        : inputOrGross;
    if (!this.round || (this.round.phase !== "finalized" && this.round.phase !== "settling")) {
      throw new Error("round is not finalized");
    }
    if (settlement.stakeLamports <= 0n || settlement.grossPayoutLamports < 0n) {
      throw new Error("settlement amounts are invalid");
    }
    if (this.round.settledBets + this.round.refundedBets >= this.round.betCount) {
      throw new Error("round has no pending bets");
    }
    if (
      settlement.reservedPayoutLamports < 0n ||
      settlement.reservedPayoutLamports > this.round.reservedPayoutLamports ||
      settlement.grossPayoutLamports > settlement.reservedPayoutLamports
    ) {
      throw new Error("settlement reserve is invalid");
    }
    if (this.bankroll.reservedPayoutLamports < settlement.reservedPayoutLamports) {
      throw new Error("bankroll reserve is invalid");
    }
    if (this.bankroll.lockedLamports < settlement.stakeLamports) {
      throw new Error("bankroll locked balance is invalid");
    }
    if (this.bankroll.vaultLamports < settlement.grossPayoutLamports) {
      throw new Error("bankroll vault balance is invalid");
    }
    const pnlDelta = settlement.stakeLamports - settlement.grossPayoutLamports;
    this.bankroll.reservedPayoutLamports -= settlement.reservedPayoutLamports;
    this.bankroll.lockedLamports -= settlement.stakeLamports;
    this.bankroll.vaultLamports -= settlement.grossPayoutLamports;
    this.bankroll.totalPaidLamports += settlement.grossPayoutLamports;
    this.bankroll.housePnlLamports += pnlDelta;
    this.round.reservedPayoutLamports -= settlement.reservedPayoutLamports;
    this.round.actualPayoutLamports += settlement.grossPayoutLamports;
    this.round.housePnlLamports += pnlDelta;
    this.round.settledBets += 1n;
  }

  applyRefund(stakeLamports: bigint, reservedPayoutLamports: bigint): void {
    if (this.round?.phase !== "expired") {
      throw new Error("round cannot accept refunds");
    }
    if (stakeLamports <= 0n || reservedPayoutLamports < 0n) {
      throw new Error("refund amounts are invalid");
    }
    if (this.round.settledBets + this.round.refundedBets >= this.round.betCount) {
      throw new Error("round has no pending bets");
    }
    if (
      reservedPayoutLamports > this.round.reservedPayoutLamports ||
      stakeLamports > this.bankroll.lockedLamports ||
      reservedPayoutLamports > this.bankroll.reservedPayoutLamports ||
      stakeLamports > this.bankroll.vaultLamports
    ) {
      throw new Error("refund exceeds reserved balances");
    }
    this.round.reservedPayoutLamports -= reservedPayoutLamports;
    this.round.refundedBets += 1n;
    this.bankroll.reservedPayoutLamports -= reservedPayoutLamports;
    this.bankroll.lockedLamports -= stakeLamports;
    this.bankroll.vaultLamports -= stakeLamports;
    this.bankroll.totalRefundedLamports += stakeLamports;
  }

  applyBankroll(input: Partial<typeof this.bankroll>): void {
    this.bankroll = { ...this.bankroll, ...input };
  }

  snapshotRound(): EngineRound {
    if (!this.round) {
      throw new Error("no round exists");
    }
    const visibleOutcome = ["finalized", "settling", "settled"].includes(this.round.phase);
    const { outcome: _outcome, ...round } = this.round;
    return {
      ...round,
      seedCommitment: new Uint8Array(this.round.seedCommitment),
      merkleRoot: new Uint8Array(this.round.merkleRoot),
      crashBps: visibleOutcome ? this.round.crashBps : null,
      instantCrash: visibleOutcome ? this.round.instantCrash : null,
      crashTimeMillis: visibleOutcome ? this.round.crashTimeMillis : null,
    };
  }

  /**
   * Recently concluded rounds, newest first, for clients that arrive mid stream.
   *
   * Without this a page load starts with an empty round history and stays empty until
   * the next round finalizes, which with a two minute round is long enough that the
   * activity page looks broken rather than empty on arrival. It carries only rounds this
   * engine has already watched reach a terminal phase, and only their revealed outcome,
   * so it cannot show a crash point the chain has not committed to.
   */
  // Snake case, because this rides on the wire snapshot and every other field there is
  // snake case. Emitting camelCase here instead meant clients looking for crash_bps found
  // nothing and the list came back empty with no error anywhere.
  private readonly observedBetKeys = new Set<string>();
  private readonly observedSettledKeys = new Set<string>();
  private readonly recentResults: {
    round_id: string;
    crash_bps: string;
    crash_time_millis: string;
    instant_crash: boolean;
    status: string;
  }[] = [];

  private static readonly MAX_RECENT_RESULTS = 20;

  private rememberResult(): void {
    const round = this.round;
    // Only a round whose outcome is actually known. A round that expired without a reveal
    // has no crash point, and inventing one here is exactly the thing this product must
    // never do.
    if (round === null) return;
    if (round.phase !== "finalized" && round.phase !== "settling" && round.phase !== "settled") {
      return;
    }
    if (round.crashBps === null || round.crashTimeMillis === null) return;
    const entry = {
      round_id: round.roundId.toString(),
      crash_bps: round.crashBps.toString(),
      crash_time_millis: round.crashTimeMillis.toString(),
      instant_crash: round.instantCrash === true,
      status: round.phase,
    };
    const existing = this.recentResults.findIndex((item) => item.round_id === entry.round_id);
    if (existing >= 0) this.recentResults.splice(existing, 1);
    this.recentResults.unshift(entry);
    while (this.recentResults.length > RoundController.MAX_RECENT_RESULTS) {
      this.recentResults.pop();
    }
  }

  snapshotData(): Record<string, unknown> {
    if (!this.round) {
      return {
        phase: "betting",
        round_id: null,
        multiplier_bps: BPS_DENOMINATOR.toString(),
        max_crash_bps: MAX_CRASH_BPS.toString(),
        recent_rounds: this.recentResults,
      };
    }
    const visibleOutcome = ["finalized", "settling", "settled"].includes(this.round.phase);
    return {
      round_id: this.round.roundId.toString(),
      phase: this.round.phase,
      finalization_required: this.round.phase === "awaiting_finalization",
      seed_commitment: Buffer.from(this.round.seedCommitment).toString("hex"),
      merkle_root: Buffer.from(this.round.merkleRoot).toString("hex"),
      merkle_depth: this.round.merkleDepth,
      merkle_tree_size: this.round.merkleTreeSize.toString(),
      start_server_time_ms: this.round.startServerTimeMs,
      expiration_deadline_ms: this.round.expirationDeadlineMs,
      crash_bps: visibleOutcome ? (this.round.crashBps?.toString() ?? null) : null,
      instant_crash: visibleOutcome ? this.round.instantCrash : null,
      recent_rounds: this.recentResults,
      crash_time_millis: visibleOutcome ? (this.round.crashTimeMillis?.toString() ?? null) : null,
      max_payout_cap: this.round.payoutCapLamports.toString(),
      payout_cap_bps: 100,
      bet_count: this.round.betCount.toString(),
      total_stake: this.round.totalStakeLamports.toString(),
      reserved_payout: this.round.reservedPayoutLamports.toString(),
      actual_payout: this.round.actualPayoutLamports.toString(),
      house_pnl: this.round.housePnlLamports.toString(),
      settled_bets: this.round.settledBets.toString(),
      refunded_bets: this.round.refundedBets.toString(),
      curve_version: "curve-exp-0.06-v1",
    };
  }
}
