import { BPS_DENOMINATOR, PAYOUT_CAP_BPS } from "@crashooor/protocol/constants";
import { curveMultiplier } from "@crashooor/protocol/curve";
import type {
  ProtocolState,
  RoundSnapshot,
  WireEnvelope,
  WireEventData,
} from "@crashooor/protocol/wire";
import { create } from "zustand";
import { formatMultiplierBps, remainingPayoutCapacity } from "@/lib/format/amount";

export type ConnectionStatus =
  | "idle"
  | "connecting"
  | "live"
  | "stale"
  | "resyncing"
  | "offline"
  | "error"
  | "demo";

export type ChartPoint = {
  elapsedMs: number;
  multiplier: number;
  source: "curve" | "server" | "crash";
};

export type LeaderboardEntry = {
  rank: number;
  player: string;
  stake: string;
  target: string;
  status: string;
};

/**
 * Reads the engine's recent concluded rounds out of a snapshot.
 *
 * Anything unexpected is skipped rather than guessed at. These rows become the numbers a
 * player reads as past results, so a value that cannot be read exactly is dropped rather
 * than coerced, and an entry without a crash point is not shown at all: an unrevealed
 * round has no result to report.
 */
function recentRoundsFromSnapshot(event: WireEnvelope): {
  roundId: string;
  multiplier: string;
  status: string;
}[] {
  const snapshot = record(event.data);
  // The snapshot nests the round payload, so the recent rows ride on that object rather
  // than beside it.
  const rows = record(snapshot.round).recent_rounds ?? snapshot.recent_rounds;
  if (!Array.isArray(rows)) return [];
  const out: { roundId: string; multiplier: string; status: string }[] = [];
  for (const row of rows) {
    const entry = record(row);
    const roundId =
      typeof entry.round_id === "string"
        ? entry.round_id
        : typeof entry.roundId === "string"
          ? entry.roundId
          : null;
    const crashBps = typeof entry.crash_bps === "string" ? entry.crash_bps : null;
    if (roundId === null || crashBps === null) continue;
    const multiplier = formatMultiplierBps(BigInt(crashBps));
    if (multiplier === null) continue;
    out.push({
      roundId,
      multiplier,
      status: typeof entry.status === "string" ? entry.status : "finalized",
    });
  }
  return out;
}

/** Seeded rows first, since they are the older ones, and live events still extend it. */
function mergeSeededHistory(
  current: HistoryEntry[],
  seeded: { roundId: string; multiplier: string; status: string }[],
): HistoryEntry[] {
  if (seeded.length === 0) return current;
  // Seeded rows come from rounds this client did not watch, so no stake is attributed to
  // anyone and no elapsed time is claimed for them. Em-dashes rather than a plausible
  // number, since the alternative is inventing a detail the stream never sent.
  const merged: HistoryEntry[] = seeded.map((row) => ({
    roundId: row.roundId,
    result: row.multiplier,
    multiplier: row.multiplier,
    stake: "—",
    status: row.status,
    time: "—",
  }));
  for (const entry of current) {
    if (merged.some((row) => row.roundId === entry.roundId)) continue;
    merged.push(entry);
  }
  return merged.slice(0, 20);
}

export type HistoryEntry = {
  roundId: string;
  result: string;
  multiplier: string;
  stake: string;
  status: string;
  time: string;
};

export type BankrollReadState = {
  status: "idle" | "loading" | "live" | "stale" | "error";
  vaultLamports: bigint | null;
  hsolSupply: bigint | null;
  exchangeRate: string | null;
  slot: string | null;
  asOfMs: number | null;
  error: string | null;
};

export type RoundCapacityState = {
  roundId: string | null;
  totalCapLamports: bigint | null;
  reservedPayoutLamports: bigint | null;
  remainingCapacityLamports: bigint | null;
};

export type GameStore = {
  status: ConnectionStatus;
  protocolState: ProtocolState;
  points: ChartPoint[];
  leaderboard: LeaderboardEntry[];
  history: HistoryEntry[];
  serverOffsetMs: number;
  lastServerTimeMs: number;
  lastMessageAtMs: number;
  error: string | null;
  bankrollRead: BankrollReadState;
  roundCapacity: RoundCapacityState;
  setStatus: (status: ConnectionStatus) => void;
  setError: (error: string | null) => void;
  setClockSample: (offsetMs: number, serverTimeMs: number) => void;
  applyProtocolState: (state: ProtocolState, event: WireEnvelope) => void;
  loadDemo: () => void;
  setBankrollRead: (value: Partial<BankrollReadState>) => void;
};

const initialProtocolState: ProtocolState = {
  streamId: null,
  leaderEpoch: null,
  lastSeq: -1n,
  round: null,
  bankroll: null,
  lastBet: null,
  lastCashout: null,
  finalizedRoundIds: [],
};

const initialBankrollRead: BankrollReadState = {
  status: "idle",
  vaultLamports: null,
  hsolSupply: null,
  exchangeRate: null,
  slot: null,
  asOfMs: null,
  error: null,
};

const initialRoundCapacity: RoundCapacityState = {
  roundId: null,
  totalCapLamports: null,
  reservedPayoutLamports: null,
  remainingCapacityLamports: null,
};

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function numericString(value: unknown, fallback = "0"): string {
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return fallback;
}

function optionalBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return null;
}

function roundDataForEvent(event: WireEnvelope): Record<string, unknown> {
  if (event.type !== "snapshot") return event.data;
  return record(record(event.data).round);
}

function roundCapacityFromEvent(
  state: ProtocolState,
  event: WireEnvelope,
  previous: RoundCapacityState,
): RoundCapacityState {
  const roundId = state.round?.roundId ?? (event.type === "snapshot" ? null : event.round_id);
  if (roundId === null) return initialRoundCapacity;
  const data = roundDataForEvent(event);
  const totalCapLamports =
    optionalBigInt(state.round?.maxPayoutCap ?? data.max_payout_cap ?? data.maxPayoutCap) ??
    (previous.roundId === roundId ? previous.totalCapLamports : null);
  const incomingReserved = optionalBigInt(data.reserved_payout ?? data.reservedPayout);
  const reservedPayoutLamports =
    incomingReserved ?? (previous.roundId === roundId ? previous.reservedPayoutLamports : null);
  return {
    roundId,
    totalCapLamports,
    reservedPayoutLamports,
    remainingCapacityLamports: remainingPayoutCapacity(totalCapLamports, reservedPayoutLamports),
  };
}

function sameRoundCapacity(left: RoundCapacityState, right: RoundCapacityState): boolean {
  return (
    left.roundId === right.roundId &&
    left.totalCapLamports === right.totalCapLamports &&
    left.reservedPayoutLamports === right.reservedPayoutLamports &&
    left.remainingCapacityLamports === right.remainingCapacityLamports
  );
}

function elapsedFromRound(round: RoundSnapshot, serverTimeMs: number): number {
  if (round.startServerTimeMs === null) return round.elapsedMs;
  return Math.max(0, serverTimeMs - round.startServerTimeMs);
}

function pointsFromRound(round: RoundSnapshot, serverTimeMs: number): ChartPoint[] {
  if (round.phase === "betting" || round.startServerTimeMs === null) {
    return [{ elapsedMs: 0, multiplier: 1, source: "curve" }];
  }
  const end =
    round.phase === "finalized" || round.phase === "settling" || round.phase === "settled"
      ? Number(round.crashTimeMillis ?? round.elapsedMs)
      : elapsedFromRound(round, serverTimeMs);
  const safeEnd = Math.max(0, Math.min(end, 3_600_000));
  const step = 50;
  const points: ChartPoint[] = [];
  for (let elapsed = 0; elapsed <= safeEnd; elapsed += step) {
    points.push({ elapsedMs: elapsed, multiplier: curveMultiplier(elapsed), source: "curve" });
  }
  if (round.phase === "finalized" || round.phase === "settling" || round.phase === "settled") {
    if (round.crashBps !== null) {
      points.push({
        elapsedMs: safeEnd,
        multiplier: Number(round.crashBps) / Number(BPS_DENOMINATOR),
        source: "crash",
      });
    }
  }
  return points.length > 0 ? points : [{ elapsedMs: 0, multiplier: 1, source: "curve" }];
}

function appendPoint(points: ChartPoint[], point: ChartPoint): ChartPoint[] {
  const previous = points.at(-1);
  if (previous && point.elapsedMs < previous.elapsedMs) return points;
  if (previous && point.elapsedMs === previous.elapsedMs) return [...points.slice(0, -1), point];
  const next = [...points, point];
  return next.length > 2400 ? next.slice(next.length - 2400) : next;
}

function pointsFromEventData(data: WireEventData, fallback: ChartPoint[]): ChartPoint[] | null {
  const curve = data.curve;
  if (!Array.isArray(curve)) return null;
  const points: ChartPoint[] = [];
  for (const item of curve) {
    const value = record(item);
    const elapsedMs = Number(numericString(value.elapsed_ms ?? value.elapsedMs, "-1"));
    const bps = value.multiplierBps ?? value.multiplier_bps;
    const multiplier =
      bps === undefined
        ? Number(value.multiplier ?? 0)
        : Number(numericString(bps, "0")) / Number(BPS_DENOMINATOR);
    if (elapsedMs >= 0 && Number.isFinite(multiplier) && multiplier > 0) {
      points.push({ elapsedMs, multiplier, source: "server" });
    }
    if (points.length >= 2400) break;
  }
  return points.length > 0 ? points : fallback;
}

function demoState(now: number): { state: ProtocolState; points: ChartPoint[] } {
  const elapsedMs = 7_850;
  const multiplier = curveMultiplier(elapsedMs);
  const round: RoundSnapshot = {
    roundId: "1842",
    phase: "running",
    finalizationRequired: false,
    seedCommitment: null,
    merkleRoot: null,
    startServerTimeMs: now - elapsedMs,
    elapsedMs,
    tick: Math.floor(elapsedMs / 50),
    multiplierBps: BigInt(Math.floor(multiplier * Number(BPS_DENOMINATOR))),
    crashBps: null,
    instantCrash: null,
    crashTimeMillis: null,
    maxPayoutCap: "1000000000",
    payoutCapBps: Number(PAYOUT_CAP_BPS),
    curveVersion: "curve-exp-0.06-v1",
    betCount: 0,
    totalStakeLamports: 0n,
  };
  return {
    state: {
      ...initialProtocolState,
      streamId: "demo-stream",
      leaderEpoch: "demo",
      lastSeq: 0n,
      round,
      bankroll: {
        vault: "42000000000",
        mint: "41000000000",
        available: "37000000000",
        locked: "2500000000",
        reserved: "2500000000",
        total: "42000000000",
        slot: null,
      },
    },
    points: pointsFromRound(round, now),
  };
}

export const useGameStore = create<GameStore>((set, get) => ({
  status: "idle",
  protocolState: initialProtocolState,
  points: [{ elapsedMs: 0, multiplier: 1, source: "curve" }],
  leaderboard: [],
  history: [],
  serverOffsetMs: 0,
  lastServerTimeMs: 0,
  lastMessageAtMs: 0,
  error: null,
  bankrollRead: initialBankrollRead,
  roundCapacity: initialRoundCapacity,
  setStatus: (status) => set({ status }),
  setError: (error) => set({ error, status: error ? "error" : get().status }),
  setClockSample: (offsetMs, serverTimeMs) =>
    set({ serverOffsetMs: offsetMs, lastServerTimeMs: serverTimeMs, lastMessageAtMs: Date.now() }),
  applyProtocolState: (state, event) => {
    const currentPoints = get().points;
    let points = currentPoints;
    if (event.type === "snapshot") {
      const snapshotData = record(event.data);
      const roundData = record(snapshotData.round);
      const roundId = typeof roundData.round_id === "string" ? roundData.round_id : event.round_id;
      const round = state.round;
      points =
        round && round.roundId === roundId
          ? (pointsFromEventData(snapshotData, pointsFromRound(round, event.server_time_ms)) ??
            pointsFromRound(round, event.server_time_ms))
          : [{ elapsedMs: 0, multiplier: 1, source: "curve" }];
    } else if (event.type === "tick") {
      const elapsedMs = Number(numericString(event.data.elapsed_ms, "0"));
      const multiplier =
        Number(numericString(event.data.multiplier_bps, "10000")) / Number(BPS_DENOMINATOR);
      if (Number.isFinite(elapsedMs) && Number.isFinite(multiplier) && multiplier > 0) {
        points = appendPoint(points, { elapsedMs, multiplier, source: "server" });
      }
    } else if (event.type === "round_committed" || event.type === "round_running") {
      points = [{ elapsedMs: 0, multiplier: 1, source: "server" }];
    } else if (
      event.type === "round_finalized" &&
      state.round &&
      state.round.crashBps !== null &&
      state.round.crashTimeMillis !== null
    ) {
      points = appendPoint(points, {
        elapsedMs: Number(state.round.crashTimeMillis),
        multiplier: Number(state.round.crashBps) / Number(BPS_DENOMINATOR),
        source: "crash",
      });
    }
    const nextRoundCapacity = roundCapacityFromEvent(state, event, get().roundCapacity);
    let history = get().protocolState.streamId === "demo-stream" ? [] : get().history;
    if (event.type === "snapshot") {
      // A page load starts with no history at all, and with a round that takes two
      // minutes to finalize that left the activity page reading as broken on arrival
      // rather than empty. The engine ships the rounds it has already watched conclude,
      // each with the outcome the chain gave it, so the list is populated on arrival and
      // the live events below keep extending it.
      history = mergeSeededHistory(history, recentRoundsFromSnapshot(event));
    }
    if (event.type === "round_finalized" && state.round?.roundId) {
      const finalizedRoundId = state.round.roundId;
      history = [
        {
          roundId: finalizedRoundId,
          result: formatMultiplierBps(state.round.crashBps ?? 0n),
          multiplier: formatMultiplierBps(state.round.crashBps ?? 0n),
          stake: "—",
          status: "finalized",
          time: "just now",
        },
        ...history.filter((entry) => entry.roundId !== finalizedRoundId),
      ].slice(0, 20);
    }
    if ((event.type === "round_settled" || event.type === "round_expired") && event.round_id) {
      history = history.map((entry) =>
        entry.roundId === event.round_id
          ? { ...entry, status: state.round?.phase ?? entry.status }
          : entry,
      );
    }
    set({
      protocolState: state,
      points,
      history,
      roundCapacity: sameRoundCapacity(get().roundCapacity, nextRoundCapacity)
        ? get().roundCapacity
        : nextRoundCapacity,
      lastServerTimeMs: event.server_time_ms,
      lastMessageAtMs: Date.now(),
      error: null,
      status: get().status === "demo" ? "live" : get().status,
    });
    if (event.type === "snapshot") {
      const bankroll = state.bankroll;
      set({
        bankrollRead: {
          ...get().bankrollRead,
          status: "live",
          vaultLamports:
            bankroll?.vault === null || bankroll?.vault === undefined
              ? null
              : BigInt(bankroll.vault),
          hsolSupply:
            bankroll?.mint === null || bankroll?.mint === undefined ? null : BigInt(bankroll.mint),
          asOfMs: event.server_time_ms,
          slot: bankroll?.slot ?? null,
        },
      });
    }
  },
  loadDemo: () => {
    const now = Date.now();
    const demo = demoState(now);
    set({
      status: "demo",
      protocolState: demo.state,
      points: demo.points,
      roundCapacity: initialRoundCapacity,
      leaderboard: [
        { rank: 1, player: "7vKp…a91Q", stake: "4.20 SOL", target: "2.40x", status: "active" },
        { rank: 2, player: "3mHs…8c2L", stake: "2.10 SOL", target: "1.85x", status: "active" },
        { rank: 3, player: "9xQd…4v7N", stake: "1.75 SOL", target: "3.00x", status: "active" },
      ],
      history: [
        {
          roundId: "1841",
          result: "—",
          multiplier: "awaiting reveal",
          stake: "—",
          status: "settled",
          time: "just now",
        },
        {
          roundId: "1840",
          result: "—",
          multiplier: "2.18x",
          stake: "—",
          status: "settled",
          time: "2m ago",
        },
        {
          roundId: "1839",
          result: "—",
          multiplier: "1.47x",
          stake: "—",
          status: "settled",
          time: "4m ago",
        },
      ],
      serverOffsetMs: 0,
      lastServerTimeMs: now,
      lastMessageAtMs: now,
      error: null,
    });
  },
  setBankrollRead: (value) => set({ bankrollRead: { ...get().bankrollRead, ...value } }),
}));

export function currentMultiplier(
  round: RoundSnapshot | null,
  serverNowMs: number,
  offsetMs: number,
): number {
  if (!round) return 1;
  if (round.phase === "awaiting_finalization")
    return Number(round.multiplierBps) / Number(BPS_DENOMINATOR);
  if (round.phase === "finalized" || round.phase === "settling" || round.phase === "settled") {
    return round.crashBps === null
      ? Number(round.multiplierBps) / Number(BPS_DENOMINATOR)
      : Number(round.crashBps) / Number(BPS_DENOMINATOR);
  }
  if (round.phase !== "running" || round.startServerTimeMs === null)
    return Number(round.multiplierBps) / Number(BPS_DENOMINATOR);
  const elapsedMs = Math.max(0, serverNowMs + offsetMs - round.startServerTimeMs);
  return curveMultiplier(Math.min(elapsedMs, 3_600_000));
}

export function formatRoundMultiplier(
  round: RoundSnapshot | null,
  serverNowMs: number,
  offsetMs: number,
): string {
  if (!round) return "—";
  return formatMultiplierBps(
    BigInt(Math.round(currentMultiplier(round, serverNowMs, offsetMs) * Number(BPS_DENOMINATOR))),
  );
}

// Development only: the realtime store is otherwise unreachable from outside React,
// so the one state that decides whether the app will let a user sign is impossible to
// inspect. Reading it from a browser or a test is how the difference between a live
// stream and a read only one was found.
if (typeof window !== "undefined" && process.env.NODE_ENV === "development") {
  (window as unknown as { __crashooorStore?: unknown }).__crashooorStore = useGameStore;
}
