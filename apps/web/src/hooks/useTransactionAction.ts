"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { useNetwork } from "@/components/NetworkProvider";
import { useWalletKitSigner } from "@/hooks/useWalletKitSigner";
import { isReadOnlyStream } from "@/lib/safety";
import {
  buildUserAction,
  runPreparedAction,
  TransactionActionError,
  type TransactionPhase,
} from "@/lib/solana/transaction-service";
import { type ActionKind, useActionStore } from "@/state/action-store";
import { useGameStore } from "@/state/game-store";

function actionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
    return crypto.randomUUID();
  return `action-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function connectedWalletChain(wallet: ReturnType<typeof useWallet>): string | null {
  const value = (wallet as unknown as { chain?: unknown }).chain;
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function useTransactionAction() {
  const wallet = useWallet();
  const { config } = useNetwork();
  const signer = useWalletKitSigner();
  const queryClient = useQueryClient();
  const streamStatus = useGameStore((state) => state.status);
  const streamId = useGameStore((state) => state.protocolState.streamId);
  const readOnly = isReadOnlyStream(streamStatus, streamId);
  const actionState = useActionStore((state) => state.state);
  const begin = useActionStore((state) => state.begin);
  const setPhase = useActionStore((state) => state.setPhase);
  const setSignature = useActionStore((state) => state.setSignature);
  const fail = useActionStore((state) => state.fail);
  const [localError, setLocalError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const walletChain = connectedWalletChain(wallet);
  const networkMatches = walletChain !== null && walletChain === config.walletChain;

  const run = useCallback(
    async (
      kind: ActionKind,
      input: { amount?: bigint; roundId?: bigint; autoCashoutBps?: number } = {},
    ) => {
      setLocalError(null);
      if (inFlight.current) return false;
      if (actionState.phase === "unknown") {
        setLocalError(
          "The previous transaction has an unknown chain outcome. Reconcile it before signing another action.",
        );
        return false;
      }
      const currentStream = useGameStore.getState();
      const currentReadOnly = isReadOnlyStream(
        currentStream.status,
        currentStream.protocolState.streamId,
      );
      if (currentReadOnly) {
        const message =
          currentStream.status === "demo"
            ? "Demo mode is read-only. Connect a production live stream before signing."
            : "Read-only mode: a live chain stream is required before signing.";
        setLocalError(message);
        return false;
      }
      if (!wallet.connected || !wallet.publicKey) {
        const message = "Connect a wallet on the selected network before signing.";
        setLocalError(message);
        return false;
      }
      if (!networkMatches) {
        const message = `Switch your wallet to ${config.name} before signing.`;
        setLocalError(message);
        return false;
      }
      if (!signer) {
        const message =
          "This wallet does not expose the versioned transaction signing capability required by crashooor.";
        setLocalError(message);
        return false;
      }
      inFlight.current = true;
      const id = actionId();
      begin(kind, id);
      try {
        const prepared = await buildUserAction(kind, signer, input);
        await runPreparedAction(prepared, {
          rpcUrl: config.rpcUrl,
          signer,
          onPhase: (phase: TransactionPhase, message?: string) => setPhase(phase, message),
          onSignature: setSignature,
        });
        await queryClient.invalidateQueries();
        return true;
      } catch (error) {
        const phase = error instanceof TransactionActionError ? error.phase : "unknown";
        const message = error instanceof Error ? error.message : "Transaction action failed";
        fail(phase, message);
        return false;
      } finally {
        inFlight.current = false;
      }
    },
    [
      actionState.phase,
      begin,
      config.rpcUrl,
      fail,
      networkMatches,
      queryClient,
      setPhase,
      setSignature,
      signer,
      wallet.connected,
      wallet.publicKey,
      config.name,
    ],
  );

  return {
    run,
    actionState,
    error: localError,
    canSign: signer !== null,
    networkMatches,
    readOnly,
    busy: !["idle", "confirmed", "finalized", "rejected", "expired"].includes(actionState.phase),
  };
}
