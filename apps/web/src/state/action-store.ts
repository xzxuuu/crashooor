import { create } from "zustand";
import type { TransactionPhase } from "@/lib/solana/transaction-service";

export type ActionKind = "bet" | "deposit" | "request_withdraw" | "cancel_withdraw" | "withdraw";

export type ActionState = {
  kind: ActionKind | null;
  phase: TransactionPhase;
  actionId: string | null;
  signature: string | null;
  message: string | null;
  error: string | null;
  startedAtMs: number | null;
};

const initialState: ActionState = {
  kind: null,
  phase: "idle",
  actionId: null,
  signature: null,
  message: null,
  error: null,
  startedAtMs: null,
};

export const useActionStore = create<{
  state: ActionState;
  begin: (kind: ActionKind, actionId: string) => void;
  setPhase: (phase: TransactionPhase, message?: string | null) => void;
  setSignature: (signature: string) => void;
  fail: (phase: TransactionPhase, error: string) => void;
  reset: () => void;
}>((set) => ({
  state: initialState,
  begin: (kind, actionId) =>
    set({
      state: { ...initialState, kind, actionId, phase: "validating", startedAtMs: Date.now() },
    }),
  setPhase: (phase, message = null) =>
    set((current) => ({ state: { ...current.state, phase, message } })),
  setSignature: (signature) => set((current) => ({ state: { ...current.state, signature } })),
  fail: (phase, error) => set((current) => ({ state: { ...current.state, phase, error } })),
  reset: () => set({ state: initialState }),
}));
