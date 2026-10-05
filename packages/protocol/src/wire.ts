import { randomUUID } from "node:crypto";
import { BPS_DENOMINATOR, MAX_CRASH_BPS, PROTOCOL_NAME, PROTOCOL_VERSION } from "./constants";

export const EVENT_TYPES = [
  "snapshot",
  "tick",
  "bet",
  "cashout",
  "round_committed",
  "round_running",
  "round_ready_to_finalize",
  "round_finalized",
  "round_settled",
  "round_expired",
  "bankroll",
  "heartbeat",
  "error",
  "resync_required",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];
export type WireSource = "engine" | "chain" | "relayer";
export type WireScope = "public" | "private";
export type RoundPhase =
  | "betting"
  | "running"
  | "awaiting_finalization"
  | "finalized"
  | "settling"
  | "settled"
  | "expired";

export type WireEventData = Record<string, unknown>;

export type WireEnvelope<T extends EventType = EventType> = {
  protocol: typeof PROTOCOL_NAME;
  v: typeof PROTOCOL_VERSION;
  type: T;
  stream_id: string;
  leader_epoch: string;
  seq: string;
  event_id: string;
  server_time_ms: number;
  cluster: string;
  program_id: string;
  round_id: string | null;
  source: WireSource;
  scope: WireScope;
  data: WireEventData;
};

export type ClientMessage =
  | {
      protocol: typeof PROTOCOL_NAME;
      v: 1;
      type: "hello";
      client_id: string;
      supported_versions: number[];
    }
  | {
      protocol: typeof PROTOCOL_NAME;
      v: 1;
      type: "resume";
      stream_id: string;
      last_seq: string;
      last_round_id: string | null;
      last_tick: number;
    }
  | {
      protocol: typeof PROTOCOL_NAME;
      v: 1;
      type: "ack";
      stream_id: string;
      seq: string;
      event_id: string;
    }
  | { protocol: typeof PROTOCOL_NAME; v: 1; type: "ping"; nonce: string; client_time_ms: number };

export type RoundSnapshot = {
  roundId: string;
  phase: RoundPhase;
  finalizationRequired: boolean;
  seedCommitment: string | null;
  merkleRoot: string | null;
  startServerTimeMs: number | null;
  elapsedMs: number;
  tick: number;
  multiplierBps: bigint;
  crashBps: bigint | null;
  instantCrash: boolean | null;
  crashTimeMillis: bigint | null;
  maxPayoutCap: string | null;
  payoutCapBps: number;
  curveVersion: string | null;
  /**
   * Round totals the house already publishes.
   *
   * Individual stakes are deliberately not on the wire, which is a privacy decision and
   * not an oversight: a public stream is not the place to publish who staked what. These
   * are the aggregates, which are already public on chain, and they are here so the live
   * table can show that a round is real instead of sitting permanently empty.
   */
  betCount: number | null;
  totalStakeLamports: bigint | null;
};

export type BankrollSnapshot = {
  vault: string | null;
  mint: string | null;
  available: string;
  locked: string;
  reserved: string;
  total: string;
  slot: string | null;
};

export type ProtocolState = {
  streamId: string | null;
  leaderEpoch: string | null;
  lastSeq: bigint;
  round: RoundSnapshot | null;
  bankroll: BankrollSnapshot | null;
  lastBet: WireEventData | null;
  lastCashout: WireEventData | null;
  finalizedRoundIds: string[];
};

export function emptyProtocolState(): ProtocolState {
  return {
    streamId: null,
    leaderEpoch: null,
    lastSeq: -1n,
    round: null,
    bankroll: null,
    lastBet: null,
    lastCashout: null,
    finalizedRoundIds: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDecimalString(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
}

function isRoundId(value: unknown): value is string | null {
  return value === null || isDecimalString(value);
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value);
}

function isPhase(value: unknown): value is RoundPhase {
  return (
    value === "betting" ||
    value === "running" ||
    value === "awaiting_finalization" ||
    value === "finalized" ||
    value === "settling" ||
    value === "settled" ||
    value === "expired"
  );
}

function requireDecimal(value: unknown, name: string): string {
  if (!isDecimalString(value)) throw new Error(`${name} must be a decimal string`);
  return value;
}

function requireSafeNumber(value: unknown, name: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name} must be a safe integer`);
  }
  return value;
}

function validateBankrollSnapshot(value: unknown): BankrollSnapshot {
  if (!isRecord(value)) throw new Error("bankroll snapshot must be an object");
  const vault = value.vault;
  const mint = value.mint;
  const slot = value.slot;
  if (vault !== null && !isDecimalString(vault)) throw new Error("bankroll vault is invalid");
  if (mint !== null && !isDecimalString(mint)) throw new Error("bankroll mint is invalid");
  if (slot !== null && !isDecimalString(slot)) throw new Error("bankroll slot is invalid");
  return {
    vault: vault as string | null,
    mint: mint as string | null,
    available: requireDecimal(value.available, "bankroll available"),
    locked: requireDecimal(value.locked, "bankroll locked"),
    reserved: requireDecimal(value.reserved, "bankroll reserved"),
    total: requireDecimal(value.total, "bankroll total"),
    slot,
  };
}

function validateRoundSnapshot(value: unknown): void {
  if (value === null) return;
  if (!isRecord(value)) throw new Error("round snapshot must be an object or null");
  if (value.round_id !== null && !isDecimalString(value.round_id)) {
    throw new Error("round snapshot id is invalid");
  }
  if (!isPhase(value.phase)) throw new Error("round snapshot phase is invalid");
  if (
    value.finalization_required !== undefined &&
    typeof value.finalization_required !== "boolean"
  ) {
    throw new Error("finalization_required is invalid");
  }
  if (value.phase === "awaiting_finalization" && value.finalization_required !== true) {
    throw new Error("awaiting finalization must be marked");
  }
  if (value.phase !== "awaiting_finalization" && value.finalization_required === true) {
    throw new Error("finalization_required is invalid for phase");
  }
  if (value.multiplier_bps !== undefined) requireDecimal(value.multiplier_bps, "multiplier_bps");
  if (value.max_crash_bps !== undefined) requireDecimal(value.max_crash_bps, "max_crash_bps");
  if (value.seed_commitment !== undefined && !isHash(value.seed_commitment)) {
    throw new Error("seed commitment is invalid");
  }
  if (value.merkle_root !== undefined && !isHash(value.merkle_root)) {
    throw new Error("Merkle root is invalid");
  }
  if (value.crash_bps !== undefined && value.crash_bps !== null) {
    requireDecimal(value.crash_bps, "crash_bps");
  }
  if (value.crash_time_millis !== undefined && value.crash_time_millis !== null) {
    requireDecimal(value.crash_time_millis, "crash_time_millis");
  }
  if (
    value.phase === "betting" ||
    value.phase === "running" ||
    value.phase === "awaiting_finalization"
  ) {
    assertNoPreFinalizationFields(value as WireEventData);
  }
}

function normalizedFieldName(value: string): string {
  return value.toLowerCase().replace(/[-_]/g, "");
}

function assertNoPreFinalizationFields(data: WireEventData): void {
  for (const key of Object.keys(data)) {
    if (data[key] === null) continue;
    const normalized = normalizedFieldName(key);
    if (
      (normalized.startsWith("crash") && normalized !== "maxcrashbps") ||
      normalized.startsWith("outcome") ||
      normalized === "seed" ||
      normalized.startsWith("instantcrash")
    ) {
      throw new Error("crash point cannot be exposed before finalization");
    }
  }
}

function validateEventData(type: EventType, roundId: string | null, data: WireEventData): void {
  if (type === "snapshot") {
    if (data.round !== undefined) validateRoundSnapshot(data.round);
    if (data.bankroll !== undefined) validateBankrollSnapshot(data.bankroll);
    return;
  }
  if (type === "tick") {
    if (roundId === null || data.phase !== "running") throw new Error("tick round is invalid");
    requireDecimal(data.tick, "tick");
    requireDecimal(data.elapsed_ms, "elapsed_ms");
    requireDecimal(data.multiplier_bps, "multiplier_bps");
    if (
      typeof data.curve_rate !== "string" ||
      !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(data.curve_rate)
    ) {
      throw new Error("curve_rate must be a decimal string");
    }
    if (BigInt(requireDecimal(data.tick_period_ms, "tick_period_ms")) <= 0n) {
      throw new Error("tick_period_ms must be positive");
    }
    if (data.crash_bps !== undefined || data.crash_time_millis !== undefined) {
      throw new Error("crash point cannot be exposed on a tick");
    }
    return;
  }
  if (type === "round_committed") {
    if (roundId === null || data.phase !== "betting") throw new Error("commit round is invalid");
    if (!isHash(data.seed_commitment) || !isHash(data.merkle_root)) {
      throw new Error("commit hashes are invalid");
    }
    requireSafeNumber(data.merkle_depth, "merkle_depth");
    requireDecimal(data.merkle_tree_size, "merkle_tree_size");
    assertNoCrashFields(data);
    return;
  }
  if (type === "round_running") {
    if (roundId === null || data.phase !== "running") throw new Error("running round is invalid");
    requireSafeNumber(data.start_server_time_ms, "start_server_time_ms");
    if (typeof data.curve_version !== "string" || data.curve_version.length === 0) {
      throw new Error("curve_version is required");
    }
    assertNoCrashFields(data);
    return;
  }
  if (type === "round_ready_to_finalize") {
    if (roundId === null || data.phase !== "awaiting_finalization") {
      throw new Error("ready round is invalid");
    }
    if (data.round_id !== undefined && data.round_id !== roundId) {
      throw new Error("ready round id is invalid");
    }
    if (data.finalization_required !== true) {
      throw new Error("ready round must require finalization");
    }
    requireSafeNumber(data.start_server_time_ms, "start_server_time_ms");
    requireDecimal(data.elapsed_ms, "elapsed_ms");
    requireDecimal(data.tick, "tick");
    if (
      typeof data.curve_rate !== "string" ||
      !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(data.curve_rate)
    ) {
      throw new Error("curve_rate must be a decimal string");
    }
    if (BigInt(requireDecimal(data.tick_period_ms, "tick_period_ms")) <= 0n) {
      throw new Error("tick_period_ms must be positive");
    }
    if (typeof data.curve_version !== "string" || data.curve_version.length === 0) {
      throw new Error("curve_version is required");
    }
    assertNoCrashFields(data);
    if (Object.keys(data).some((key) => key.toLowerCase().includes("seed"))) {
      throw new Error("seed cannot be exposed before finalization");
    }
    const allowed = new Set([
      "round_id",
      "phase",
      "start_server_time_ms",
      "elapsed_ms",
      "tick",
      "curve_rate",
      "tick_period_ms",
      "curve_version",
      "finalization_required",
    ]);
    if (Object.keys(data).some((key) => !allowed.has(key))) {
      throw new Error("ready event fields are invalid");
    }
    return;
  }
  if (type === "round_finalized") {
    if (roundId === null || data.phase !== "finalized")
      throw new Error("finalized round is invalid");
    requireDecimal(data.crash_bps, "crash_bps");
    requireDecimal(data.crash_time_millis, "crash_time_millis");
    if (data.instant_crash !== undefined && typeof data.instant_crash !== "boolean") {
      throw new Error("instant_crash must be boolean");
    }
    return;
  }
  if (type === "round_settled") {
    if (roundId === null || (data.phase !== "settling" && data.phase !== "settled")) {
      throw new Error("settled round is invalid");
    }
    return;
  }
  if (type === "round_expired") {
    if (roundId === null || data.phase !== "expired") {
      throw new Error("expired round is invalid");
    }
    return;
  }
  if (type === "bet") {
    if (roundId === null) throw new Error("bet round is invalid");
    requireDecimal(data.stake_lamports, "stake_lamports");
    if (data.auto_cashout_bps !== undefined) {
      requireDecimal(data.auto_cashout_bps, "auto_cashout_bps");
    }
    if (data.status !== "pending" && data.status !== "refunded") {
      throw new Error("bet status is invalid");
    }
    assertNoPreFinalizationFields(data);
    return;
  }
  if (type === "cashout") {
    if (roundId === null) throw new Error("cashout round is invalid");
    requireDecimal(data.gross_payout_lamports, "gross_payout_lamports");
    assertNoPreFinalizationFields(data);
    return;
  }
  if (type === "heartbeat") {
    assertNoPreFinalizationFields(data);
    return;
  }
  if (type === "bankroll") {
    validateBankrollSnapshot(data);
    return;
  }
  if (type === "error" || type === "resync_required") {
    if (
      typeof data.code !== "string" ||
      typeof data.message !== "string" ||
      typeof data.retryable !== "boolean"
    ) {
      throw new Error("error event fields are invalid");
    }
  }
}

function assertNoCrashFields(data: WireEventData): void {
  assertNoPreFinalizationFields(data);
}

export function validateServerEvent(value: unknown): WireEnvelope {
  if (!isRecord(value)) {
    throw new Error("event must be an object");
  }
  if (value.protocol !== PROTOCOL_NAME || value.v !== PROTOCOL_VERSION) {
    throw new Error("unsupported protocol version");
  }
  if (typeof value.type !== "string" || !EVENT_TYPES.includes(value.type as EventType)) {
    throw new Error("unknown event type");
  }
  if (typeof value.stream_id !== "string" || value.stream_id.length === 0) {
    throw new Error("stream_id is required");
  }
  if (typeof value.leader_epoch !== "string" || value.leader_epoch.length === 0) {
    throw new Error("leader_epoch is required");
  }
  if (!isDecimalString(value.seq)) {
    throw new Error("seq must be an unsigned decimal string");
  }
  if (typeof value.event_id !== "string" || value.event_id.length === 0) {
    throw new Error("event_id is required");
  }
  if (typeof value.server_time_ms !== "number" || !Number.isSafeInteger(value.server_time_ms)) {
    throw new Error("server_time_ms must be a safe integer");
  }
  if (!isRoundId(value.round_id) || !isRecord(value.data)) {
    throw new Error("invalid event data");
  }
  if (value.source !== "engine" && value.source !== "chain" && value.source !== "relayer") {
    throw new Error("invalid event source");
  }
  if (value.scope !== "public" && value.scope !== "private") {
    throw new Error("invalid event scope");
  }
  if (typeof value.cluster !== "string" || typeof value.program_id !== "string") {
    throw new Error("cluster and program_id are required");
  }
  validateEventData(value.type as EventType, value.round_id, value.data);
  return value as WireEnvelope;
}

export function validateClientMessage(value: unknown): ClientMessage {
  if (!isRecord(value) || value.protocol !== PROTOCOL_NAME || value.v !== PROTOCOL_VERSION) {
    throw new Error("unsupported client protocol version");
  }
  if (value.type === "hello") {
    if (
      typeof value.client_id !== "string" ||
      !Array.isArray(value.supported_versions) ||
      value.supported_versions.length === 0 ||
      !value.supported_versions.every(
        (version) => typeof version === "number" && Number.isSafeInteger(version) && version >= 1,
      )
    ) {
      throw new Error("invalid hello");
    }
    return value as ClientMessage;
  }
  if (value.type === "resume") {
    if (
      typeof value.stream_id !== "string" ||
      !isDecimalString(value.last_seq) ||
      !isRoundId(value.last_round_id)
    ) {
      throw new Error("invalid resume");
    }
    if (
      typeof value.last_tick !== "number" ||
      !Number.isSafeInteger(value.last_tick) ||
      value.last_tick < 0
    ) {
      throw new Error("invalid resume tick");
    }
    return value as ClientMessage;
  }
  if (value.type === "ack") {
    if (
      typeof value.stream_id !== "string" ||
      !isDecimalString(value.seq) ||
      typeof value.event_id !== "string"
    ) {
      throw new Error("invalid ack");
    }
    return value as ClientMessage;
  }
  if (value.type === "ping") {
    if (
      typeof value.nonce !== "string" ||
      typeof value.client_time_ms !== "number" ||
      !Number.isFinite(value.client_time_ms)
    ) {
      throw new Error("invalid ping");
    }
    return value as ClientMessage;
  }
  throw new Error("unknown client message type");
}

function stringField(data: WireEventData, key: string): string | null {
  const value = data[key];
  return typeof value === "string" ? value : null;
}

function bigintField(data: WireEventData, key: string, fallback = 0n): bigint {
  const value = data[key];
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    return BigInt(value);
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  return fallback;
}

function numberField(data: WireEventData, key: string, fallback = 0): number {
  const value = data[key];
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (isDecimalString(value)) {
    const number = BigInt(value);
    if (number <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(number);
  }
  return fallback;
}

function roundFromData(
  roundId: string,
  data: WireEventData,
  previous: RoundSnapshot | null,
): RoundSnapshot {
  const phaseValue = stringField(data, "phase");
  const phase: RoundPhase =
    phaseValue === "betting" ||
    phaseValue === "running" ||
    phaseValue === "awaiting_finalization" ||
    phaseValue === "finalized" ||
    phaseValue === "settling" ||
    phaseValue === "settled" ||
    phaseValue === "expired"
      ? phaseValue
      : (previous?.phase ?? "betting");
  const revealCrash = phase === "finalized" || phase === "settling" || phase === "settled";
  return {
    roundId,
    phase,
    finalizationRequired: phase === "awaiting_finalization",
    seedCommitment: stringField(data, "seed_commitment") ?? previous?.seedCommitment ?? null,
    merkleRoot: stringField(data, "merkle_root") ?? previous?.merkleRoot ?? null,
    startServerTimeMs:
      typeof data.start_server_time_ms === "number"
        ? data.start_server_time_ms
        : (previous?.startServerTimeMs ?? null),
    elapsedMs: numberField(data, "elapsed_ms", previous?.elapsedMs ?? 0),
    tick: numberField(data, "tick", previous?.tick ?? 0),
    multiplierBps: bigintField(data, "multiplier_bps", previous?.multiplierBps ?? BPS_DENOMINATOR),
    crashBps: revealCrash
      ? data.crash_bps === null
        ? null
        : bigintField(data, "crash_bps", previous?.crashBps ?? 0n)
      : null,
    instantCrash: revealCrash
      ? typeof data.instant_crash === "boolean"
        ? data.instant_crash
        : (previous?.instantCrash ?? false)
      : null,
    crashTimeMillis: revealCrash
      ? data.crash_time_millis === null
        ? null
        : bigintField(data, "crash_time_millis", previous?.crashTimeMillis ?? 0n)
      : null,
    maxPayoutCap: stringField(data, "max_payout_cap") ?? previous?.maxPayoutCap ?? null,
    payoutCapBps: numberField(data, "payout_cap_bps", previous?.payoutCapBps ?? 100),
    curveVersion: stringField(data, "curve_version") ?? previous?.curveVersion ?? null,
    betCount:
      data.bet_count === undefined
        ? (previous?.betCount ?? null)
        : numberField(data, "bet_count", 0),
    totalStakeLamports:
      data.total_stake === undefined
        ? (previous?.totalStakeLamports ?? null)
        : bigintField(data, "total_stake", 0n),
  };
}

const ROUND_SCOPED_EVENTS: ReadonlySet<string> = new Set([
  "round_running",
  "round_ready_to_finalize",
  "round_finalized",
  "round_settled",
  "round_expired",
  "tick",
  "bet",
  "cashout",
]);

function isRoundTransitionAllowed(previous: RoundSnapshot | null, event: WireEnvelope): boolean {
  const nextRoundId = event.round_id;
  if (event.type === "round_committed") {
    return previous === null || ["settled", "expired"].includes(previous.phase);
  }
  if (!ROUND_SCOPED_EVENTS.has(event.type)) return true;
  if (previous === null || nextRoundId === null || previous.roundId !== nextRoundId) {
    return false;
  }
  if (event.type === "round_running") {
    return previous.phase === "betting" || previous.phase === "running";
  }
  if (event.type === "tick") return previous.phase === "running";
  if (event.type === "round_ready_to_finalize") return previous.phase === "running";
  if (event.type === "round_finalized") return previous.phase === "awaiting_finalization";
  if (event.type === "round_settled") {
    return previous.phase === "finalized" || previous.phase === "settling";
  }
  if (event.type === "bet") return previous.phase === "betting";
  if (event.type === "cashout") {
    return ["finalized", "settling", "settled"].includes(previous.phase);
  }
  return true;
}

export type ApplyEventResult = {
  state: ProtocolState;
  accepted: boolean;
  duplicate: boolean;
  needsResync: boolean;
  gapFrom: bigint | null;
  gapTo: bigint | null;
};

export function applyServerEvent(
  previousState: ProtocolState,
  event: WireEnvelope,
): ApplyEventResult {
  const validated = validateServerEvent(event);
  const state = { ...previousState, finalizedRoundIds: [...previousState.finalizedRoundIds] };
  if (validated.type === "snapshot") {
    const snapshotData = validated.data.round;
    const roundId =
      isRecord(snapshotData) && typeof snapshotData.round_id === "string"
        ? snapshotData.round_id
        : validated.round_id;
    state.streamId = validated.stream_id;
    state.leaderEpoch = validated.leader_epoch;
    state.lastSeq = BigInt(validated.seq);
    state.lastBet = null;
    state.lastCashout = null;
    state.finalizedRoundIds = [];
    state.bankroll = null;
    state.round =
      snapshotData === null || roundId === null
        ? null
        : roundFromData(roundId, snapshotData as WireEventData, null);
    if (validated.data.bankroll !== undefined) {
      state.bankroll = validateBankrollSnapshot(validated.data.bankroll);
    }
    return {
      state,
      accepted: true,
      duplicate: false,
      needsResync: false,
      gapFrom: null,
      gapTo: null,
    };
  }
  if (state.streamId !== validated.stream_id || state.leaderEpoch !== validated.leader_epoch) {
    return {
      state,
      accepted: false,
      duplicate: false,
      needsResync: true,
      gapFrom: state.lastSeq < 0n ? null : state.lastSeq + 1n,
      gapTo: BigInt(validated.seq),
    };
  }
  const sequence = BigInt(validated.seq);
  if (sequence <= state.lastSeq) {
    return {
      state,
      accepted: false,
      duplicate: true,
      needsResync: false,
      gapFrom: null,
      gapTo: null,
    };
  }
  if (sequence !== state.lastSeq + 1n) {
    return {
      state,
      accepted: false,
      duplicate: false,
      needsResync: true,
      gapFrom: state.lastSeq + 1n,
      gapTo: sequence,
    };
  }
  if (!isRoundTransitionAllowed(state.round, validated)) {
    return {
      state,
      accepted: false,
      duplicate: false,
      needsResync: true,
      gapFrom: state.lastSeq + 1n,
      gapTo: sequence,
    };
  }
  state.lastSeq = sequence;
  if (
    validated.round_id !== null &&
    (validated.type === "round_committed" ||
      validated.type === "round_running" ||
      validated.type === "round_ready_to_finalize" ||
      validated.type === "tick" ||
      validated.type === "round_finalized" ||
      validated.type === "round_settled")
  ) {
    state.round = roundFromData(validated.round_id, validated.data, state.round);
  }
  if (
    validated.type === "round_finalized" &&
    validated.round_id !== null &&
    !state.finalizedRoundIds.includes(validated.round_id)
  ) {
    state.finalizedRoundIds.push(validated.round_id);
  }
  if (validated.type === "bet") {
    state.lastBet = validated.data;
  }
  if (validated.type === "cashout") {
    state.lastCashout = validated.data;
  }
  if (validated.type === "bankroll") {
    state.bankroll = validateBankrollSnapshot(validated.data);
  }
  return {
    state,
    accepted: true,
    duplicate: false,
    needsResync: false,
    gapFrom: null,
    gapTo: null,
  };
}

export class SequenceReducer {
  private state = emptyProtocolState();

  get current(): ProtocolState {
    return this.state;
  }

  apply(event: WireEnvelope): ApplyEventResult {
    const result = applyServerEvent(this.state, event);
    this.state = result.state;
    return result;
  }

  reset(): void {
    this.state = emptyProtocolState();
  }
}

export class EventSequencer {
  private sequence = 0n;

  constructor(
    readonly streamId: string,
    readonly leaderEpoch: string,
    private readonly cluster: string,
    private readonly programId: string,
    private readonly clock: () => number = Date.now,
  ) {}

  next<T extends EventType>(
    type: T,
    roundId: string | null,
    data: WireEventData,
    source: WireSource = "engine",
    scope: WireScope = "public",
  ): WireEnvelope<T> {
    this.sequence += 1n;
    return {
      protocol: PROTOCOL_NAME,
      v: PROTOCOL_VERSION,
      type,
      stream_id: this.streamId,
      leader_epoch: this.leaderEpoch,
      seq: this.sequence.toString(),
      event_id: randomUUID(),
      server_time_ms: this.clock(),
      cluster: this.cluster,
      program_id: this.programId,
      round_id: roundId,
      source,
      scope,
      data,
    };
  }
}

export function encodeWireEvent(event: WireEnvelope): string {
  return JSON.stringify(event, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
}

export function decodeWireEvent(value: string): WireEnvelope {
  return validateServerEvent(JSON.parse(value));
}

export function makeErrorData(
  code: string,
  message: string,
  retryable: boolean,
  requestId?: string,
): WireEventData {
  return {
    code,
    message,
    retryable,
    request_id: requestId ?? null,
  };
}

export function maxBps(): bigint {
  return MAX_CRASH_BPS;
}
