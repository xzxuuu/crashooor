"use client";

import Link from "next/link";
import { AppShell } from "@/components/AppShell";
import { CrashChart } from "@/components/game/CrashChart";
import { useCanonicalRound, useUserBet } from "@/hooks/useChainData";
import { describeBetOutcome, formatMultiplierBps, formatSol } from "@/lib/format/amount";
import { useGameStore } from "@/state/game-store";

const REVEALED_STATES = new Set(["Finalized", "Completed"]);

/**
 * The round's outcome as the chain recorded it.
 *
 * Nothing here is interpolated or taken from the curve. The GameRound account only
 * carries a usable crash point once the program has revealed it, and the state field
 * says which that is, so the state is the gate and the number is simply displayed. A
 * crash point of zero is not treated as a missing one: the program can legitimately
 * produce one, and a value that exists is reported rather than filtered out.
 */
function ConfirmedOutcome({
  roundId,
  state,
  crashBps,
  crashTimeMillis,
}: {
  roundId: string;
  state: string;
  crashBps: number;
  crashTimeMillis: bigint;
}) {
  if (!REVEALED_STATES.has(state)) {
    return (
      <div className="mt-4 rounded-xl border border-hairline bg-white/3 p-4">
        <p className="text-xs text-ink-muted">On-chain outcome</p>
        <p className="mt-2 text-sm text-ink">
          Round {roundId} is {state.toLowerCase()} on chain. It has not been revealed, so no crash
          value is shown.
        </p>
      </div>
    );
  }
  return (
    <div className="mt-4 rounded-xl border border-hairline bg-white/3 p-4">
      <p className="text-xs text-ink-muted">On-chain outcome</p>
      <p className="metric-value mt-2 font-mono text-magenta-soft">
        {formatMultiplierBps(BigInt(Math.round(crashBps)))}
        {` at ${(Number(crashTimeMillis) / 1000).toFixed(2)}s`}
      </p>
      <p className="mt-2 text-[11px] text-ink-muted">
        Read from the GameRound account for round {roundId}. This is the program&apos;s own reveal,
        not a value derived from the curve.
      </p>
    </div>
  );
}

/**
 * The connected wallet's own bet on this round, when it has one.
 *
 * This was missing and it is the number a player most wants: the round page reported the
 * crash point faithfully and said nothing about whether their money was safe. A bet that
 * was paid, lost or refunded is only visible by decoding the UserBet account, so the app
 * had the answer on chain and never showed it.
 */
function YourBet({ roundId }: { roundId: string }) {
  const betQuery = useUserBet(roundId);
  const bet = betQuery.data ?? null;
  if (bet === null || bet.roundId.toString() !== roundId) return null;
  return (
    <div className="mt-4 rounded-xl border border-hairline bg-white/3 p-4" data-testid="round-bet">
      <p className="text-xs text-ink-muted">Your bet on this round</p>
      <p className="mt-2 text-sm text-ink">{describeBetOutcome(bet)}</p>
      <p className="mt-2 text-[11px] text-ink-muted">
        Stake {formatSol(bet.stakeLamports, 4)} SOL, read from your UserBet account for round{" "}
        {roundId} on chain rather than from the stream.
      </p>
    </div>
  );
}

export function RoundReplayPage({ roundId }: { roundId: string }) {
  const currentRound = useGameStore((state) => state.protocolState.round?.roundId ?? null);
  const roundQuery = useCanonicalRound(roundId);
  const round = roundQuery.data ?? null;

  return (
    <AppShell>
      <div className="space-y-5">
        <section className="panel p-5 sm:p-6">
          <p className="eyebrow">Round detail</p>
          <h1 className="mt-2 text-2xl font-semibold text-ink">Round #{roundId}</h1>
          <p className="mt-2 text-sm text-ink-muted">
            The outcome below is read from this round&apos;s on-chain account. The chart is the
            latest public stream round, and no crash value is inferred for a round the chain has not
            revealed.
          </p>
          {roundQuery.isSuccess && round === null && (
            <p className="mt-3 text-sm text-amber">
              No round account exists at id {roundId} on this cluster, so there is nothing to show.
              An absent round is reported as absent rather than as a round without a crash.
            </p>
          )}
          {roundQuery.isError && (
            <p className="mt-3 text-sm text-amber">
              The round account could not be read, so no outcome is shown. An unreadable round is
              reported as unreadable rather than as a round without a crash.
            </p>
          )}
          {round !== null && (
            <ConfirmedOutcome
              roundId={roundId}
              state={String(round.state)}
              crashBps={Number(round.crashBps)}
              crashTimeMillis={BigInt(round.crashTimeMillis)}
            />
          )}
          <YourBet roundId={roundId} />
          <Link
            className="mt-4 inline-flex text-sm text-magenta underline-offset-4 hover:underline"
            href="/activity"
          >
            Back to activity
          </Link>
        </section>
        <CrashChart />
        {currentRound !== roundId && (
          <p className="text-xs text-amber">
            The requested round is not the currently active stream round; the chart above is the
            latest public round.
          </p>
        )}
      </div>
    </AppShell>
  );
}
