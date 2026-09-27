"use client";

import { AppShell } from "@/components/AppShell";
import { NetworkSelector } from "@/components/wallet/NetworkSelector";

export function SettingsPage() {
  return (
    <AppShell>
      <div className="space-y-5">
        <section className="panel p-5 sm:p-6">
          <p className="eyebrow">Preferences</p>
          <h1 className="mt-2 text-2xl font-semibold text-ink">Settings</h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-ink-muted">
            Network selection changes the public RPC and wallet connection context. The reveal
            boundary is always enforced by the shared protocol reducer.
          </p>
        </section>
        <section className="panel p-5 sm:p-6">
          <h2 className="text-lg font-semibold text-ink">Network</h2>
          <div className="mt-4">
            <NetworkSelector />
          </div>
          <p className="mt-3 text-xs text-ink-muted">
            Use the same network in your wallet. A wallet connected to a different cluster cannot
            sign for this table.
          </p>
        </section>
        <section className="panel p-5 sm:p-6">
          <h2 className="text-lg font-semibold text-ink">Motion and accessibility</h2>
          <p className="mt-2 text-sm leading-relaxed text-ink-muted">
            The chart follows your system reduced-motion preference and also provides a local Reduce
            motion control. Canvas data remains available in a semantic table.
          </p>
        </section>
      </div>
    </AppShell>
  );
}
