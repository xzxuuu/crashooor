"use client";

import { useGameStore } from "@/state/game-store";

export function ConnectionBadge() {
  const status = useGameStore((state) => state.status);
  const label = status === "demo" ? "Demo data" : status;
  return (
    <div
      className="flex items-center gap-2 text-xs capitalize text-ink-muted"
      role="status"
      aria-live="polite"
    >
      <span className="status-dot" data-status={status} aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}
