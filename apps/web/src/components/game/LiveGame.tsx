"use client";

import { AppShell } from "@/components/AppShell";
import { ActiveLeaderboard } from "@/components/game/ActiveLeaderboard";
import { BetPanel } from "@/components/game/BetPanel";
import { CrashChart } from "@/components/game/CrashChart";
import { RecentHistory } from "@/components/game/RecentHistory";
import { RoundHeader } from "@/components/game/RoundHeader";
import { StatusTimeline } from "@/components/game/StatusTimeline";

export function LiveGame() {
  return (
    <AppShell>
      <div className="space-y-5 pb-6">
        <RoundHeader />
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1.65fr)_minmax(320px,0.85fr)]">
          <div className="min-w-0 space-y-5">
            <CrashChart />
            <ActiveLeaderboard />
          </div>
          <div className="min-w-0 space-y-5">
            <BetPanel />
            <StatusTimeline />
          </div>
        </div>
        <RecentHistory />
      </div>
    </AppShell>
  );
}
