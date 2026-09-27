"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useNetwork } from "@/components/NetworkProvider";
import {
  readCanonicalBankroll,
  readRound,
  readUserBalances,
  readUserBet,
  readWithdrawal,
} from "@/lib/solana/chain-reads";
import { useGameStore } from "@/state/game-store";

export function useCanonicalBankroll() {
  const { config } = useNetwork();
  const setBankrollRead = useGameStore((state) => state.setBankrollRead);
  const query = useQuery({
    queryKey: ["canonical-bankroll", config.rpcUrl],
    queryFn: ({ signal }) => readCanonicalBankroll(config.rpcUrl, signal),
    refetchInterval: 10_000,
  });
  useEffect(() => {
    if (query.isError)
      setBankrollRead({
        status: "error",
        error: query.error instanceof Error ? query.error.message : "Bankroll read failed",
      });
    if (query.isFetching && !query.data) setBankrollRead({ status: "loading", error: null });
    if (query.data) {
      setBankrollRead({
        status: "live",
        vaultLamports: query.data.vaultLamports,
        hsolSupply: query.data.hsolSupply,
        exchangeRate: query.data.exchangeRate,
        slot: query.data.slot,
        asOfMs: Date.now(),
        error: null,
      });
    }
  }, [query.data, query.error, query.isError, query.isFetching, setBankrollRead]);
  return query;
}

export function useCanonicalRound(roundId: string | null) {
  const { config } = useNetwork();
  const streamStatus = useGameStore((state) => state.status);
  return useQuery({
    queryKey: ["canonical-round", config.rpcUrl, roundId],
    queryFn: ({ signal }) => readRound(config.rpcUrl, BigInt(roundId ?? "0"), signal),
    enabled: roundId !== null && streamStatus === "live",
    refetchInterval: 5_000,
  });
}

export function useUserBalances() {
  const { config } = useNetwork();
  const wallet = useWallet();
  const owner = wallet.publicKey?.toBase58() ?? null;
  return useQuery({
    queryKey: ["wallet-balances", config.rpcUrl, owner],
    queryFn: ({ signal }) => readUserBalances(config.rpcUrl, owner ?? "", signal),
    enabled: owner !== null,
    refetchInterval: 10_000,
  });
}

export function useWithdrawal() {
  const { config } = useNetwork();
  const wallet = useWallet();
  const owner = wallet.publicKey?.toBase58() ?? null;
  return useQuery({
    queryKey: ["withdrawal", config.rpcUrl, owner],
    queryFn: ({ signal }) => readWithdrawal(config.rpcUrl, owner ?? "", signal),
    enabled: owner !== null,
    refetchInterval: 15_000,
  });
}

export function useUserBet(roundId: string | null) {
  const { config } = useNetwork();
  const wallet = useWallet();
  const owner = wallet.publicKey?.toBase58() ?? null;
  return useQuery({
    queryKey: ["user-bet", config.rpcUrl, owner, roundId],
    queryFn: ({ signal }) =>
      readUserBet(config.rpcUrl, owner ?? "", BigInt(roundId ?? "0"), signal),
    enabled: owner !== null && roundId !== null,
    refetchInterval: 5_000,
  });
}
