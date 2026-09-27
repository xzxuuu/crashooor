"use client";

import { useGameStore } from "@/state/game-store";

export function ConnectionBanner() {
  const status = useGameStore((state) => state.status);
  const error = useGameStore((state) => state.error);
  if (status === "live" && !error) return null;
  const message =
    status === "demo"
      ? "Read-only demo mode: no production game WebSocket is configured. Wallet actions are disabled."
      : (error ??
        (status === "stale"
          ? "Read-only: the stream is stale. Wallet actions resume only after continuity returns."
          : `Read-only: realtime status ${status}. A live chain stream is required for wallet actions.`));
  const tone =
    status === "error" || status === "offline"
      ? "border-rose/30 bg-rose/10 text-rose-soft"
      : "border-amber/30 bg-amber/10 text-amber";
  return (
    <div
      className={`mb-5 rounded-xl border px-4 py-3 text-sm ${tone}`}
      role={status === "error" ? "alert" : "status"}
      aria-live="polite"
    >
      {message}
    </div>
  );
}
