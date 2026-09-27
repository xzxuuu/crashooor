"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { NetworkProvider } from "@/components/NetworkProvider";
import { RealtimeProvider } from "@/components/RealtimeProvider";
import { WalletProviders } from "@/components/WalletProviders";

export function AppProviders({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { staleTime: 4_000, refetchOnWindowFocus: false, retry: 1 },
        },
      }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      <NetworkProvider>
        <WalletProviders>
          <RealtimeProvider>{children}</RealtimeProvider>
        </WalletProviders>
      </NetworkProvider>
    </QueryClientProvider>
  );
}
