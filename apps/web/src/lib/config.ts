import { PROGRAM_ID, PROTOCOL_VERSION } from "@crashooor/protocol/constants";

export type ClusterName = "localnet" | "devnet" | "mainnet-beta";

export type ClusterConfig = {
  name: ClusterName;
  label: string;
  rpcUrl: string;
  rpcWsUrl: string;
  explorerUrl: string;
  walletChain: string;
};

const CLUSTER_CONFIG: Record<ClusterName, ClusterConfig> = {
  localnet: {
    name: "localnet",
    label: "Localnet",
    rpcUrl: "http://127.0.0.1:8899",
    rpcWsUrl: "ws://127.0.0.1:8900",
    explorerUrl: "http://127.0.0.1:3000",
    walletChain: "solana:localnet",
  },
  devnet: {
    name: "devnet",
    label: "Devnet",
    rpcUrl: "https://api.devnet.solana.com",
    rpcWsUrl: "wss://api.devnet.solana.com",
    explorerUrl: "https://explorer.solana.com/?cluster=devnet",
    walletChain: "solana:devnet",
  },
  "mainnet-beta": {
    name: "mainnet-beta",
    label: "Mainnet",
    rpcUrl: "https://api.mainnet-beta.solana.com",
    rpcWsUrl: "wss://api.mainnet-beta.solana.com",
    explorerUrl: "https://explorer.solana.com",
    walletChain: "solana:mainnet",
  },
};

function configuredCluster(): ClusterName {
  const value = process.env.NEXT_PUBLIC_SOLANA_CLUSTER;
  if (value === undefined) return "devnet";
  if (value === "localnet" || value === "devnet" || value === "mainnet-beta") return value;
  throw new Error("NEXT_PUBLIC_SOLANA_CLUSTER is invalid");
}

function validatedEndpoint(value: string, protocols: string[], name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  if (!protocols.includes(url.protocol)) throw new Error(`${name} has an invalid protocol`);
  if (url.username || url.password) throw new Error(`${name} must not contain credentials`);
  return value;
}

function configuredRpcUrl(cluster: ClusterName): string {
  const value =
    cluster === "localnet"
      ? (process.env.NEXT_PUBLIC_SOLANA_RPC_URL_LOCALNET ?? CLUSTER_CONFIG.localnet.rpcUrl)
      : cluster === "devnet"
        ? (process.env.NEXT_PUBLIC_SOLANA_RPC_URL_DEVNET ?? CLUSTER_CONFIG.devnet.rpcUrl)
        : (process.env.NEXT_PUBLIC_SOLANA_RPC_URL_MAINNET ?? CLUSTER_CONFIG["mainnet-beta"].rpcUrl);
  return validatedEndpoint(value, ["http:", "https:"], "Solana RPC URL");
}

function configuredWsUrl(cluster: ClusterName): string {
  const value =
    cluster === "localnet"
      ? (process.env.NEXT_PUBLIC_SOLANA_WS_URL_LOCALNET ?? CLUSTER_CONFIG.localnet.rpcWsUrl)
      : cluster === "devnet"
        ? (process.env.NEXT_PUBLIC_SOLANA_WS_URL_DEVNET ?? CLUSTER_CONFIG.devnet.rpcWsUrl)
        : (process.env.NEXT_PUBLIC_SOLANA_WS_URL_MAINNET ??
          CLUSTER_CONFIG["mainnet-beta"].rpcWsUrl);
  return validatedEndpoint(value, ["ws:", "wss:"], "Solana WebSocket URL");
}

export function getClusterConfig(cluster: ClusterName): ClusterConfig {
  const base = CLUSTER_CONFIG[cluster];
  return { ...base, rpcUrl: configuredRpcUrl(cluster), rpcWsUrl: configuredWsUrl(cluster) };
}

export function getDefaultCluster(): ClusterName {
  return configuredCluster();
}

export function getGameWebSocketUrl(): string | null {
  const configured = process.env.NEXT_PUBLIC_GAME_WS_URL;
  if (configured) {
    const value = validatedEndpoint(configured, ["ws:", "wss:"], "Game WebSocket URL");
    if (process.env.NODE_ENV === "production" && !value.startsWith("wss://")) {
      throw new Error("Game WebSocket URL must use wss in production");
    }
    return value;
  }
  if (process.env.NODE_ENV === "development") return "ws://127.0.0.1:8787";
  return null;
}

export function getPublicRuntimeConfig() {
  return {
    programId: PROGRAM_ID,
    protocolVersion: PROTOCOL_VERSION,
    defaultCluster: getDefaultCluster(),
    gameWebSocketUrl: getGameWebSocketUrl(),
    clusters: (["localnet", "devnet", "mainnet-beta"] as const).map((cluster) =>
      getClusterConfig(cluster),
    ),
  };
}
