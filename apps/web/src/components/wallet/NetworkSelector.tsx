"use client";

import { useNetwork } from "@/components/NetworkProvider";
import type { ClusterName } from "@/lib/config";

export function NetworkSelector() {
  const { cluster, setCluster } = useNetwork();
  return (
    <label className="flex items-center gap-2 text-xs text-ink-muted">
      <span className="sr-only">Solana network</span>
      <select
        className="select min-h-9 w-auto py-1.5 text-xs"
        value={cluster}
        onChange={(event) => setCluster(event.target.value as ClusterName)}
      >
        <option value="localnet">Localnet</option>
        <option value="devnet">Devnet</option>
        <option value="mainnet-beta">Mainnet</option>
      </select>
    </label>
  );
}
