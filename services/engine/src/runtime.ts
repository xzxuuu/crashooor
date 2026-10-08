import type { DecodedUserBet } from "@crashooor/chain";
import {
  CURVE_RATE_PER_SECOND,
  decodeWireEvent,
  EventSequencer,
  encodeWireEvent,
  HEARTBEAT_PERIOD_MS,
  PROGRAM_ID,
  TICK_PERIOD_MS,
  type WireEnvelope,
  type WireEventData,
  type WireScope,
  type WireSource,
} from "@crashooor/protocol";
import { StreamBroadcaster } from "./broadcaster";
import type { EventBus } from "./bus";
import { DriftFreeScheduler, type ScheduledTick, type SchedulerClock } from "./scheduler";
import {
  type EngineRound,
  type FinalizationObservation,
  RoundController,
  type TickProjection,
} from "./state";

export const ENGINE_EVENT_CHANNEL = "crashooor:engine:events";

export type EngineRuntimeOptions = {
  controller?: RoundController;
  sequencer?: EventSequencer;
  broadcaster?: StreamBroadcaster;
  bus?: EventBus;
  eventChannel?: string;
  cluster?: string;
  schedulerClock?: SchedulerClock;
  periodMs?: number;
  maxCatchUpTicks?: number;
  heartbeatPeriodMs?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
};

function withoutCrashFields(data: Record<string, unknown>): WireEventData {
  const output = { ...data };
  delete output.crash_bps;
  delete output.crash_time_millis;
  return output;
}

export class EngineRuntime {
  readonly controller: RoundController;
  readonly sequencer: EventSequencer;
  readonly broadcaster: StreamBroadcaster;
  readonly scheduler: DriftFreeScheduler;
  readonly bus: EventBus | undefined;
  readonly eventChannel: string;
  readonly cluster: string;

  private readonly now: () => number;
  private readonly onError: (error: unknown) => void;
  private readonly heartbeatPeriodMs: number;
  private readonly broadcasterEventSink: boolean;
  private busChain = Promise.resolve();
  private running = false;
  private closed = false;

  constructor(options: EngineRuntimeOptions = {}) {
    this.controller = options.controller ?? new RoundController({ now: options.now });
    this.now = options.now ?? Date.now;
    this.onError = options.onError ?? (() => undefined);
    this.eventChannel = options.eventChannel ?? ENGINE_EVENT_CHANNEL;
    this.cluster = options.cluster ?? process.env.ENGINE_CLUSTER ?? "localnet";
    this.bus = options.bus;
    this.heartbeatPeriodMs = options.heartbeatPeriodMs ?? HEARTBEAT_PERIOD_MS;
    if (!Number.isFinite(this.heartbeatPeriodMs) || this.heartbeatPeriodMs <= 0) {
      throw new Error("heartbeat period is invalid");
    }
    this.sequencer =
      options.sequencer ??
      options.broadcaster?.sequencer ??
      new EventSequencer(crypto.randomUUID(), "1", this.cluster, PROGRAM_ID, this.now);
    this.broadcasterEventSink = options.broadcaster === undefined;
    this.broadcaster =
      options.broadcaster ??
      new StreamBroadcaster(
        this.sequencer,
        () => this.snapshotData(),
        256,
        524_288,
        524_288,
        (event) => this.publishToBus(event),
      );
    this.scheduler = new DriftFreeScheduler({
      periodMs: options.periodMs,
      maxCatchUpTicks: options.maxCatchUpTicks,
      clock: options.schedulerClock,
      onTick: (tick) => this.handleScheduledTick(tick),
    });
  }

  get isRunning(): boolean {
    return this.running;
  }

  get current(): EngineRound | null {
    return this.controller.current;
  }

  get finalizationRequested(): boolean {
    return this.controller.current?.finalizationRequested ?? false;
  }

  start(): void {
    if (this.closed) throw new Error("engine runtime is closed");
    if (this.running) return;
    this.running = true;
    this.broadcaster.startHeartbeat(
      null,
      { chain_commitment: "confirmed" },
      this.heartbeatPeriodMs,
    );
    void this.scheduler.start().catch((error) => {
      this.running = false;
      this.reportError(error);
    });
  }

  async stop(): Promise<void> {
    if (!this.running && !this.scheduler.isRunning) {
      await this.flush();
      return;
    }
    this.running = false;
    this.broadcaster.stopHeartbeat();
    await this.scheduler.stop();
    await this.flush();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.stop();
    this.closed = true;
    this.broadcaster.close();
    await this.bus?.close();
  }

  async flush(): Promise<void> {
    await this.busChain;
  }

  async subscribeBus(listener: (event: WireEnvelope) => void | Promise<void>): Promise<() => void> {
    if (!this.bus) return () => undefined;
    return this.bus.subscribe(this.eventChannel, (payload) => {
      try {
        return Promise.resolve(listener(decodeWireEvent(payload))).catch((error) => {
          this.reportError(error);
        });
      } catch (error) {
        this.reportError(error);
      }
    });
  }

  heartbeat(data: WireEventData, roundId: string | null = null): WireEnvelope {
    return this.emit("heartbeat", roundId, data);
  }

  error(data: WireEventData, roundId: string | null = null): WireEnvelope {
    return this.emit("error", roundId, data);
  }

  snapshotData(): WireEventData {
    return {
      round: this.controller.snapshotData(),
      bankroll: this.bankrollData(),
    };
  }

  /**
   * Drop a round the chain has already moved past.
   *
   * The controller refuses to commit while a round is live, so without this the
   * engine could never catch up to a chain that had moved on, and sat streaming a
   * betting phase for a round that had already finished.
   */
  abandonRound(roundId: bigint): boolean {
    return this.controller.abandon(roundId);
  }

  commitRound(input: Parameters<RoundController["commit"]>[0]): EngineRound {
    const round = this.controller.commit(input);
    this.emit(
      "round_committed",
      round.roundId.toString(),
      withoutCrashFields(this.controller.snapshotData()),
    );
    return round;
  }

  startRound(seed: Uint8Array, startServerTimeMs = this.now()): EngineRound {
    const projection = this.controller.start(seed, startServerTimeMs);
    const round = this.controller.current;
    if (!round) throw new Error("round did not start");
    this.emit(
      "round_running",
      round.roundId.toString(),
      withoutCrashFields({
        ...this.controller.snapshotData(),
        phase: "running",
        start_server_time_ms: startServerTimeMs,
        curve_version: "curve-exp-0.06-v1",
      }),
    );
    if (projection?.finalizationRequired) {
      this.requestFinalizationFromProjection(startServerTimeMs, projection);
    }
    return this.controller.current ?? round;
  }

  /**
   * Folds the bets the chain reports into the round being published.
   *
   * This is what makes the round's own numbers mean anything. The engine does not place
   * bets, so nothing else ever advanced betCount, totalStake or reservedPayout, and the
   * snapshot published zeros for a round that had real bets on it.
   */
  applyObservedBets(
    bets: readonly Pick<
      DecodedUserBet,
      "roundId" | "player" | "stakeLamports" | "autoCashoutBps"
    >[],
  ): EngineRound | null {
    this.controller.applyObservedBets(bets);
    return this.controller.current;
  }

  applyBet(input: { roundId: bigint; stakeLamports: bigint; autoCashoutBps: bigint }): void {
    this.controller.applyBet(input);
    const round = this.controller.current;
    if (round) {
      this.emit("bet", round.roundId.toString(), {
        stake_lamports: input.stakeLamports.toString(),
        auto_cashout_bps: input.autoCashoutBps.toString(),
        status: "pending",
      });
      this.emitBankroll();
    }
  }

  confirmFinalizedFromChain(observation: FinalizationObservation): EngineRound {
    const current = this.controller.current;
    if (!current) throw new Error("no round exists");
    const wasFinalized =
      current.phase === "finalized" || current.phase === "settling" || current.phase === "settled";
    const round = this.controller.confirmFinalizedFromChain(observation);
    if (!wasFinalized) {
      this.emit("round_finalized", round.roundId.toString(), this.controller.snapshotData());
    }
    return round;
  }

  settleRound(): EngineRound | null {
    const current = this.controller.current;
    if (current?.phase !== "finalized") return current;
    const round = this.controller.settle();
    this.emit("round_settled", round.roundId.toString(), this.controller.snapshotData());
    this.emitBankroll();
    return round;
  }

  /**
   * Moves the active round to expired once its finalization deadline has passed.
   *
   * This exists because the controller could expire and the runtime could refund,
   * but nothing connected the two: a round the chain expired left the engine
   * holding locked stake with no public way to release it, even though the
   * observer correctly emitted refund steps. Refunds still go through
   * refundBet, one bet at a time, and only work once this has been called.
   */
  expireRound(
    atMs = this.now(),
    deadlineMs = this.current?.expirationDeadlineMs ?? null,
  ): EngineRound {
    const round = this.controller.expire(atMs, deadlineMs);
    this.emit("round_expired", round.roundId.toString(), this.controller.snapshotData());
    this.emitBankroll();
    return round;
  }

  refundBet(stakeLamports: bigint, reservedPayoutLamports: bigint): void {
    this.controller.applyRefund(stakeLamports, reservedPayoutLamports);
    const round = this.controller.current;
    if (round) {
      this.emit("bet", round.roundId.toString(), {
        stake_lamports: stakeLamports.toString(),
        status: "refunded",
      });
      this.emitBankroll();
    }
  }

  private handleScheduledTick(scheduled: ScheduledTick): void {
    const wallNow = this.now();
    const projection = this.controller.tick(wallNow);
    if (!projection) return;
    const roundId = projection.roundId.toString();
    if (projection.finalizationRequired) {
      this.requestFinalizationFromProjection(wallNow, projection);
      return;
    }
    this.emit("tick", roundId, {
      phase: "running",
      tick: projection.tick.toString(),
      elapsed_ms: projection.elapsedMs.toString(),
      multiplier_bps: projection.multiplierBps.toString(),
      curve_rate: projection.curveRate.toString(),
      tick_period_ms: projection.tickPeriodMs.toString(),
      missed_ticks: scheduled.missedTicks.toString(),
      coalesced_ticks: scheduled.coalescedTicks.toString(),
      scheduled_at: scheduled.scheduledAt.toString(),
      observed_at: wallNow.toString(),
    });
  }

  requestFinalization(atMs = this.now()): EngineRound | null {
    const projection: TickProjection = {
      roundId: this.controller.current?.roundId ?? 0n,
      tick: 0,
      elapsedMs: 0,
      multiplierBps: 0n,
      curveRate: CURVE_RATE_PER_SECOND,
      tickPeriodMs: TICK_PERIOD_MS,
      shouldFinalize: false,
      finalizationRequired: true,
    };
    return this.requestFinalizationFromProjection(atMs, projection);
  }

  private requestFinalizationFromProjection(
    atMs: number,
    projection: TickProjection,
  ): EngineRound | null {
    try {
      const requested = this.controller.requestFinalization(atMs);
      if (!requested) return null;
      this.emit(
        "round_ready_to_finalize",
        projection.roundId.toString(),
        {
          round_id: projection.roundId.toString(),
          phase: "awaiting_finalization",
          start_server_time_ms: requested.startServerTimeMs ?? atMs,
          elapsed_ms: projection.elapsedMs.toString(),
          tick: projection.tick.toString(),
          curve_rate: projection.curveRate.toString(),
          tick_period_ms: projection.tickPeriodMs.toString(),
          curve_version: "curve-exp-0.06-v1",
          finalization_required: true,
        },
        "relayer",
        "public",
      );
      return requested;
    } catch (error) {
      this.reportError(error);
      return null;
    }
  }

  private emit(
    type: Parameters<StreamBroadcaster["next"]>[0],
    roundId: string | null,
    data: WireEventData,
    source: WireSource = "engine",
    scope: WireScope = "public",
  ): WireEnvelope {
    const event = this.broadcaster.sequencer.next(type, roundId, data, source, scope);
    this.broadcaster.publish(event);
    if (!this.broadcasterEventSink) this.publishToBus(event);
    return event;
  }

  private emitBankroll(): void {
    this.emit("bankroll", this.controller.current?.roundId.toString() ?? null, this.bankrollData());
  }

  private bankrollData(): WireEventData {
    const bankroll = this.controller.bankrollProjection;
    const available =
      bankroll.vaultLamports - bankroll.lockedLamports - bankroll.reservedPayoutLamports;
    return {
      // Null means the chain has not answered yet. Zero would claim an emptied
      // house, and the web app renders null as an em dash precisely so the two are
      // never confused.
      vault: bankroll.vaultObserved ? bankroll.vaultLamports.toString() : null,
      mint: bankroll.supplyObserved ? bankroll.hsolSupplyLamports.toString() : null,
      available: (available > 0n ? available : 0n).toString(),
      locked: bankroll.lockedLamports.toString(),
      reserved: bankroll.reservedPayoutLamports.toString(),
      total: bankroll.vaultLamports.toString(),
      slot:
        bankroll.observedSlotLamports === null ? null : bankroll.observedSlotLamports.toString(),
    };
  }

  private publishToBus(event: WireEnvelope): void {
    if (!this.bus) return;
    const payload = encodeWireEvent(event);
    this.busChain = this.busChain
      .catch(() => undefined)
      .then(() => this.bus?.publish(this.eventChannel, payload))
      .catch((error) => {
        this.reportError(error);
      });
  }

  private reportError(error: unknown): void {
    try {
      this.onError(error);
    } catch {}
  }
}

export function createEngineRuntime(options: EngineRuntimeOptions = {}): EngineRuntime {
  return new EngineRuntime(options);
}
