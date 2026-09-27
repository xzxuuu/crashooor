"use client";

import { isVersionedTransaction } from "@solana/wallet-adapter-base";
import { useWallet } from "@solana/wallet-adapter-react";
import { useMemo } from "react";
import { createWalletKitSigner } from "@/lib/solana/transaction-service";

export function useWalletKitSigner() {
  const wallet = useWallet();
  return useMemo(() => {
    const publicKey = wallet.publicKey;
    const signTransaction = wallet.signTransaction;
    if (!publicKey || !signTransaction) return null;
    return createWalletKitSigner(publicKey.toBase58(), async (transaction) => {
      const signed = await signTransaction(transaction);
      if (!isVersionedTransaction(signed))
        throw new Error("Wallet returned a legacy transaction; versioned signing is required");
      return signed;
    });
  }, [wallet.publicKey, wallet.signTransaction]);
}
