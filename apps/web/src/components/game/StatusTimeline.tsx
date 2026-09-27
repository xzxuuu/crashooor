"use client";

import type { TransactionPhase } from "@/lib/solana/transaction-service";
import { useActionStore } from "@/state/action-store";

const steps: Array<{ phase: TransactionPhase; label: string; source: string }> = [
  { phase: "validating", label: "Input validated", source: "browser" },
  { phase: "building", label: "Transaction built", source: "Kit + IDL" },
  { phase: "simulating", label: "Simulation checked", source: "RPC" },
  { phase: "awaiting_signature", label: "Wallet signature requested", source: "wallet" },
  { phase: "submitted", label: "Broadcast accepted", source: "RPC" },
  { phase: "confirmed", label: "Chain confirmed", source: "Solana" },
  { phase: "finalized", label: "Chain finalized", source: "Solana" },
];

const order: Record<TransactionPhase, number> = {
  idle: -1,
  validating: 0,
  building: 1,
  simulating: 2,
  awaiting_signature: 3,
  signed: 3,
  submitted: 4,
  confirmed: 5,
  finalized: 6,
  rejected: 4,
  expired: 4,
  unknown: 4,
};

export function StatusTimeline() {
  const phase = useActionStore((state) => state.state.phase);
  const current = order[phase];
  return (
    <section className="panel p-4 sm:p-5" aria-labelledby="timeline-heading">
      <p className="eyebrow">Action lifecycle</p>
      <h2 id="timeline-heading" className="mt-1 text-lg font-semibold text-ink">
        Transaction status
      </h2>
      <ol className="mt-4 space-y-3">
        {steps.map((step) => {
          const complete =
            current > order[step.phase] || (phase === "finalized" && order[step.phase] < 6);
          const active = current === order[step.phase];
          return (
            <li key={step.phase} className="flex items-start gap-3 text-sm">
              <span
                className={`mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full border text-[10px] ${complete ? "border-magenta/60 bg-magenta/15 text-magenta-soft" : active ? "border-amber/60 bg-amber/15 text-amber" : "border-hairline text-ink-faint"}`}
                aria-hidden="true"
              >
                {complete ? "✓" : active ? "•" : ""}
              </span>
              <span className={active ? "text-ink" : complete ? "text-ink-soft" : "text-ink-faint"}>
                {step.label}
                <span className="ml-2 text-[10px] uppercase tracking-wider text-ink-faint">
                  {step.source}
                </span>
              </span>
            </li>
          );
        })}
      </ol>
      <p className="mt-4 text-xs leading-relaxed text-ink-muted">
        A submitted transaction is not a confirmed transaction. A target or eligibility event is not
        a cashout guarantee.
      </p>
    </section>
  );
}
