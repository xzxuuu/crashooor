"use client";

import { formatSol } from "@/lib/format/amount";
import { useGameStore } from "@/state/game-store";

export function ActiveLeaderboard() {
  const entries = useGameStore((state) => state.leaderboard);
  const round = useGameStore((state) => state.protocolState.round);
  return (
    <section className="panel overflow-hidden" aria-labelledby="leaderboard-heading">
      <div className="border-b border-hairline px-4 py-3 sm:px-5">
        <p className="eyebrow">Live table</p>
        <h2 id="leaderboard-heading" className="mt-1 text-lg font-semibold text-ink">
          Active leaderboard
        </h2>
      </div>
      {entries.length === 0 ? (
        <div className="px-4 py-5 sm:px-5">
          {/*
            This table can never fill from the stream, because individual stakes are
            deliberately not published: a public stream is not the place to say who staked
            what. Leaving it permanently empty read as a broken feature rather than as a
            decision, so the round totals the house already publishes are shown instead.
            They are the same numbers the GameRound account carries.
          */}
          {round?.betCount !== null && round?.betCount !== undefined ? (
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <div>
                <dt className="text-xs text-ink-muted">Bets this round</dt>
                <dd className="metric-value mt-1 font-mono text-ink">{round.betCount}</dd>
              </div>
              <div>
                <dt className="text-xs text-ink-muted">Total staked</dt>
                <dd className="metric-value mt-1 font-mono text-ink">
                  {round.totalStakeLamports === null || round.totalStakeLamports === undefined
                    ? "\u2014"
                    : `${formatSol(round.totalStakeLamports, 4)} SOL`}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-ink-muted">Payout cap</dt>
                <dd className="metric-value mt-1 font-mono text-ink">
                  {round.maxPayoutCap === null
                    ? "\u2014"
                    : `${formatSol(BigInt(round.maxPayoutCap), 4)} SOL`}
                </dd>
              </div>
            </dl>
          ) : (
            <p className="text-sm text-ink-muted">
              No round totals have been published for this round yet.
            </p>
          )}
          <p className="mt-4 text-xs text-ink-muted">
            Individual stakes are not published on the public stream, so there is no per player
            ranking here. Totals are read from the round the stream reports.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="data-table">
            <caption className="sr-only">Active round leaderboard</caption>
            <thead>
              <tr>
                <th scope="col">Rank</th>
                <th scope="col">Player</th>
                <th scope="col">Stake</th>
                <th scope="col">Target</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={`${entry.rank}-${entry.player}`}>
                  <td>{entry.rank}</td>
                  <td className="font-mono">{entry.player}</td>
                  <td>{entry.stake}</td>
                  <td>{entry.target}</td>
                  <td>
                    <span className="rounded-full bg-magenta/10 px-2 py-1 text-xs text-magenta-soft">
                      {entry.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
