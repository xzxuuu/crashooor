"use client";

import Link from "next/link";
import { AppShell } from "@/components/AppShell";
import { CrashChart } from "@/components/game/CrashChart";
import { useGameStore } from "@/state/game-store";

export function RoundReplayPage({ roundId }: { roundId: string }) {
  const currentRound = useGameStore((state) => state.protocolState.round?.roundId ?? null);
  return (
    <AppShell>
      <div className="space-y-5">
        <section className="panel p-5 sm:p-6">
          <p className="eyebrow">Round detail</p>
          <h1 className="mt-2 text-2xl font-semibold text-ink">Round #{roundId}</h1>
          <p className="mt-2 text-sm text-ink-muted">
            Historical replay is bounded to the public stream snapshot. No crash value is inferred
            for a round that has not emitted <code>round_finalized</code>.
          </p>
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
