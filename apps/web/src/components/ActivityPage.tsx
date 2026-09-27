"use client";

import Link from "next/link";
import { AppShell } from "@/components/AppShell";
import { useGameStore } from "@/state/game-store";

export function ActivityPage() {
  const history = useGameStore((state) => state.history);
  return (
    <AppShell>
      <div className="space-y-5">
        <section className="panel p-5 sm:p-6">
          <p className="eyebrow">Public activity</p>
          <h1 className="mt-2 text-2xl font-semibold text-ink">Round history</h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-ink-muted">
            Only chain-confirmed outcomes are shown as finalized. Backend projections and client
            interpolation are never substituted for a revealed crash.
          </p>
        </section>
        <section className="panel overflow-hidden">
          <div className="overflow-x-auto">
            <table className="data-table">
              <caption className="px-5 py-3 text-left text-sm text-ink-muted">
                Recent finalized rounds
              </caption>
              <thead>
                <tr>
                  <th scope="col">Round</th>
                  <th scope="col">Multiplier</th>
                  <th scope="col">Status</th>
                  <th scope="col">Time</th>
                  <th scope="col">Open</th>
                </tr>
              </thead>
              <tbody>
                {history.length === 0 ? (
                  <tr>
                    <td colSpan={5}>No finalized rounds are available in this stream.</td>
                  </tr>
                ) : (
                  history.map((entry) => (
                    <tr key={entry.roundId}>
                      <td className="font-mono">#{entry.roundId}</td>
                      <td>{entry.multiplier}</td>
                      <td>{entry.status}</td>
                      <td>{entry.time}</td>
                      <td>
                        <Link
                          className="text-magenta underline-offset-4 hover:underline"
                          href={`/rounds/${entry.roundId}`}
                        >
                          View
                        </Link>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </AppShell>
  );
}
