"use client";

import { useEffect, useState } from "react";
import { formatMultiplierBps } from "@/lib/format/amount";
import { currentMultiplier, useGameStore } from "@/state/game-store";

type RoundView = {
  phase: string;
  roundId: string;
  multiplier: string;
  elapsed: string;
  payoutCap: string;
  crash: string;
};

function readRound(): RoundView {
  const state = useGameStore.getState();
  const round = state.protocolState.round;
  const nowServer = Date.now() + state.serverOffsetMs;
  const lastPoint = state.points.at(-1);
  const frozen =
    state.status === "connecting" ||
    state.status === "stale" ||
    state.status === "offline" ||
    state.status === "resyncing" ||
    state.status === "error";
  const multiplier = frozen ? (lastPoint?.multiplier ?? 1) : currentMultiplier(round, nowServer, 0);
  const elapsed = frozen
    ? (lastPoint?.elapsedMs ?? 0)
    : round?.phase === "running" && round.startServerTimeMs !== null
      ? Math.max(0, nowServer - round.startServerTimeMs)
      : (round?.elapsedMs ?? 0);
  const crash =
    round &&
    (round.phase === "finalized" || round.phase === "settling" || round.phase === "settled") &&
    round.crashBps !== null
      ? `${formatMultiplierBps(round.crashBps)} at ${(Number(round.crashTimeMillis ?? 0) / 1000).toFixed(2)}s`
      : "Not revealed";
  return {
    phase: round?.phase ?? "offline",
    roundId: round?.roundId ?? "—",
    multiplier: formatMultiplierBps(BigInt(Math.round(multiplier * 10_000))),
    elapsed: `${(elapsed / 1000).toFixed(2)}s`,
    payoutCap: round?.maxPayoutCap ?? "—",
    crash,
  };
}

function phaseLabel(phase: string): string {
  if (phase === "betting") return "Betting open";
  if (phase === "running") return "Curve running";
  if (phase === "awaiting_finalization") return "Awaiting on-chain reveal";
  if (phase === "finalized") return "Reveal confirmed";
  if (phase === "settling") return "Settling";
  if (phase === "settled") return "Settled";
  if (phase === "expired") return "Expired";
  return "Waiting for stream";
}

/**
 * A deterministic first render, so the server and the browser agree.
 *
 * readRound reads Date.now(), so using it as the state initializer made the markup
 * the server produced differ from the markup React expected on hydration: the elapsed
 * counter and the multiplier were computed twice, milliseconds apart. React then threw
 * the tree away and rebuilt it, which is both a warning in development and a discarded
 * render in production. The first paint is the frozen reading, and the real one is
 * taken once mounted, which is when a clock means anything on the client anyway.
 */
const FIRST_RENDER: RoundView = {
  phase: "offline",
  roundId: "—",
  multiplier: "1.00x",
  elapsed: "0.00s",
  payoutCap: "—",
  crash: "Not revealed",
};

export function RoundHeader() {
  const [view, setView] = useState<RoundView>(FIRST_RENDER);
  useEffect(() => {
    setView(readRound());
    const timer = window.setInterval(() => setView(readRound()), 250);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <section className="panel panel-glow p-4 sm:p-5" aria-labelledby="round-heading">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="eyebrow">Current round</p>
          <h1
            id="round-heading"
            className="readout mt-2 text-2xl font-semibold tracking-tight text-ink sm:text-3xl"
          >
            Round {view.roundId}
          </h1>
          <p className="mt-1 text-sm text-ink-muted">{phaseLabel(view.phase)}</p>
        </div>
        <div className="text-right">
          <p className="eyebrow">Presentation multiplier</p>
          <p className="metric-value mt-1 font-mono text-magenta-soft">{view.multiplier}</p>
          <p className="readout mt-1 text-xs text-ink-muted">elapsed {view.elapsed}</p>
        </div>
      </div>
      <div className="mt-5 grid gap-3 border-t border-hairline pt-4 text-xs sm:grid-cols-3">
        <div>
          <p className="text-ink-muted">Payout cap</p>
          <p className="mt-1 font-mono text-ink">{view.payoutCap} lamports</p>
        </div>
        <div>
          <p className="text-ink-muted">Reveal state</p>
          <p className="mt-1 text-ink">{view.crash}</p>
        </div>
        <div>
          <p className="text-ink-muted">Settlement source</p>
          <p className="mt-1 text-ink">Chain finalization event</p>
        </div>
      </div>
    </section>
  );
}
