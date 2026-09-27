import type { ReactNode } from "react";
import { ConnectionBanner } from "@/components/game/ConnectionBanner";
import { SiteHeader } from "@/components/SiteHeader";

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col">
      <div aria-hidden="true" className="grid-horizon" />
      <div aria-hidden="true" className="scanlines" />
      <SiteHeader />
      <div className="mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8">
        <ConnectionBanner />
      </div>
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
        {children}
      </main>
      <footer className="mx-auto w-full max-w-7xl px-4 pb-8 sm:px-6 lg:px-8">
        <div className="flex flex-col gap-2 border-t border-hairline pt-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="readout text-[0.68rem] tracking-[0.18em] text-ink-faint uppercase">
            crashooor · on-chain state is authoritative
          </p>
          <p className="readout text-[0.68rem] tracking-[0.18em] text-ink-faint uppercase">
            never infer a reveal before finalization
          </p>
        </div>
      </footer>
    </div>
  );
}
