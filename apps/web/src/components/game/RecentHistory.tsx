"use client";

import { useGameStore } from "@/state/game-store";

export function RecentHistory() {
  const entries = useGameStore((state) => state.history);
  return (
    <section className="panel overflow-hidden" aria-labelledby="history-heading">
      <div className="border-b border-hairline px-4 py-3 sm:px-5">
        <p className="eyebrow">Archive</p>
        <h2 id="history-heading" className="mt-1 text-lg font-semibold text-ink">
          Recent rounds
        </h2>
      </div>
      {entries.length === 0 ? (
        <p className="px-4 py-6 text-sm text-ink-muted sm:px-5">
          Finalized rounds will appear here after chain confirmation.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="data-table">
            <caption className="sr-only">Recent finalized rounds</caption>
            <thead>
              <tr>
                <th scope="col">Round</th>
                <th scope="col">Multiplier</th>
                <th scope="col">Status</th>
                <th scope="col">Time</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.roundId}>
                  <td className="font-mono">#{entry.roundId}</td>
                  <td>{entry.multiplier}</td>
                  <td>{entry.status}</td>
                  <td>{entry.time}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
