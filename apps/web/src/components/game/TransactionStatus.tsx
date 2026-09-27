"use client";

import type { TransactionPhase } from "@/lib/solana/transaction-service";
import { useActionStore } from "@/state/action-store";

const phaseLabels: Record<TransactionPhase, string> = {
  idle: "Ready",
  validating: "Validating",
  building: "Building",
  simulating: "Simulating",
  awaiting_signature: "Awaiting wallet",
  signed: "Signed",
  submitted: "Submitted",
  confirmed: "Confirmed",
  finalized: "Finalized",
  rejected: "Rejected",
  expired: "Expired",
  unknown: "Unknown",
};

export function TransactionStatus({ localError = null }: { localError?: string | null }) {
  const state = useActionStore((value) => value.state);
  if (state.phase === "idle" && !localError) return null;
  return (
    <div
      className={`rounded-xl border px-3 py-3 text-xs ${state.phase === "rejected" || state.phase === "expired" || state.phase === "unknown" ? "border-rose/30 bg-rose/10 text-rose-soft" : "border-magenta/25 bg-magenta/10 text-magenta-soft"}`}
      role={
        state.phase === "rejected" || state.phase === "expired" || state.phase === "unknown"
          ? "alert"
          : "status"
      }
      aria-live="polite"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="font-semibold">{phaseLabels[state.phase]}</span>
        {state.signature && (
          <span className="font-mono text-[10px] text-ink-muted">
            {state.signature.slice(0, 12)}…
          </span>
        )}
      </div>
      <p className="mt-1 leading-relaxed">
        {localError ??
          state.error ??
          state.message ??
          "Follow the wallet and chain status before treating this action as complete."}
      </p>
    </div>
  );
}
