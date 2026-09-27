"use client";

import { useGameStore } from "@/state/game-store";

export function ActiveLeaderboard() {
  const entries = useGameStore((state) => state.leaderboard);
  return (
    <section className="panel overflow-hidden" aria-labelledby="leaderboard-heading">
      <div className="border-b border-hairline px-4 py-3 sm:px-5">
        <p className="eyebrow">Live table</p>
        <h2 id="leaderboard-heading" className="mt-1 text-lg font-semibold text-ink">
          Active leaderboard
        </h2>
      </div>
      {entries.length === 0 ? (
        <p className="px-4 py-6 text-sm text-ink-muted sm:px-5">
          No active player projections are available from the public stream.
        </p>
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
