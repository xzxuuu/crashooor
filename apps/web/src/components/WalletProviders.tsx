"use client";

import type { WalletAdapter } from "@solana/wallet-adapter-base";
import { PhantomWalletAdapter } from "@solana/wallet-adapter-phantom";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import { SolflareWalletAdapter } from "@solana/wallet-adapter-solflare";
import { type ReactNode, useMemo } from "react";
import { useNetwork } from "@/components/NetworkProvider";
import { LocalDevnetWalletAdapterConstructor } from "@/lib/solana/local-devnet-wallet";

export function WalletProviders({ children }: { children: ReactNode }) {
  const { cluster, config } = useNetwork();
  const wallets = useMemo(() => {
    // Typed as the union the provider accepts rather than the concrete classes,
    // which would otherwise reject any third adapter.
    const adapters: WalletAdapter[] = [new PhantomWalletAdapter(), new SolflareWalletAdapter()];
    // The local burner is only offered when the server has been told to serve
    // one. The route is the thing that decides, and it refuses mainnet outright, so
    // registering the adapter here cannot put a key in front of a mainnet page.
    if (process.env.NEXT_PUBLIC_ENABLE_LOCAL_DEVNET_WALLET === "1") {
      // Cast, and the reason is narrow: the adapter base types its events against
      // its own event map while eventemitter3 types them as `any`, so the two are
      // never assignable however faithful the implementation is. Every member the
      // provider calls exists with the right shape; the provider only reaches for
      // connect, disconnect, error, signTransaction and signAllTransactions, and
      // all five are implemented.
      adapters.push(new LocalDevnetWalletAdapterConstructor() as unknown as WalletAdapter);
    }
    return adapters;
  }, []);
  return (
    <ConnectionProvider key={cluster} endpoint={config.rpcUrl} config={{ commitment: "confirmed" }}>
      <WalletProvider wallets={wallets} autoConnect localStorageKey="crashooor:wallet">
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
