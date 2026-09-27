"use client";

import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import {
  type ClusterConfig,
  type ClusterName,
  getClusterConfig,
  getDefaultCluster,
} from "@/lib/config";

type NetworkContextValue = {
  cluster: ClusterName;
  config: ClusterConfig;
  setCluster: (cluster: ClusterName) => void;
};

const NetworkContext = createContext<NetworkContextValue | null>(null);

function readStoredCluster(): ClusterName | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem("crashooor:cluster");
    return stored === "localnet" || stored === "devnet" || stored === "mainnet-beta"
      ? stored
      : null;
  } catch {
    return null;
  }
}

function persistCluster(cluster: ClusterName): void {
  try {
    window.localStorage.setItem("crashooor:cluster", cluster);
  } catch {}
}

export function NetworkProvider({ children }: { children: ReactNode }) {
  const [cluster, setClusterState] = useState<ClusterName>(() => getDefaultCluster());
  const config = useMemo(() => getClusterConfig(cluster), [cluster]);

  useEffect(() => {
    const stored = readStoredCluster();
    if (stored) setClusterState(stored);
  }, []);

  const setCluster = (nextCluster: ClusterName) => {
    persistCluster(nextCluster);
    setClusterState(nextCluster);
  };

  return (
    <NetworkContext.Provider value={{ cluster, config, setCluster }}>
      {children}
    </NetworkContext.Provider>
  );
}

export function useNetwork(): NetworkContextValue {
  const value = useContext(NetworkContext);
  if (!value) throw new Error("useNetwork must be used inside NetworkProvider");
  return value;
}
