import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  createKeyPairSignerFromBytes,
  getAddressDecoder,
  type TransactionSigner,
} from "@solana/kit";
import { JobStore } from "./jobs";
import { createChainInstructionResolver, type PlayerSignerProvider } from "./resolver";
import { createKitRpcAdapter, type SolanaRpcPort } from "./rpc";
import { type InstructionResolver, KitTransactionExecutor, Relayer } from "./submitter";

export class RelayerConfigurationError extends Error {
  readonly code = "relay_configuration_invalid";

  constructor(detail: string) {
    super(`relayer configuration rejected: ${detail}`);
    this.name = "RelayerConfigurationError";
  }
}

export type RelayerEnvironment = Record<string, string | undefined>;

export type RelayerRuntime = {
  store: JobStore;
  relayer: Relayer;
  authorityAddress: string | null;
  close(): void;
};

function required(env: RelayerEnvironment, key: string): string {
  const value = env[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RelayerConfigurationError(`${key} is required`);
  }
  return value.trim();
}

function optionalBigInt(env: RelayerEnvironment, key: string): bigint | undefined {
  const value = env[key];
  if (value === undefined || value.trim().length === 0) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(value.trim())) {
    throw new RelayerConfigurationError(`${key} must be an unsigned integer`);
  }
  return BigInt(value.trim());
}

export async function loadKeyPairSigner(path: string): Promise<TransactionSigner> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new RelayerConfigurationError("authority keypair file could not be read");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RelayerConfigurationError("authority keypair file is not valid JSON");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 64 ||
    !parsed.every(
      (entry) => Number.isInteger(entry) && (entry as number) >= 0 && (entry as number) <= 255,
    )
  ) {
    throw new RelayerConfigurationError("authority keypair file must hold 64 bytes");
  }
  const stored = Uint8Array.from(parsed as number[]);
  const storedPublicKey = stored.slice(32, 64);
  const signer = await createKeyPairSignerFromBytes(stored).catch(() => {
    throw new RelayerConfigurationError(
      "authority keypair file is not a solana keypair of private key and public key halves",
    );
  });
  if (String(signer.address) !== String(getAddressDecoder().decode(storedPublicKey))) {
    throw new RelayerConfigurationError("authority keypair does not match its stored public key");
  }
  return signer;
}

export async function createRelayerRuntime(
  env: RelayerEnvironment,
  overrides: {
    rpc?: SolanaRpcPort;
    playerSigners?: PlayerSignerProvider;
  } = {},
): Promise<RelayerRuntime> {
  const rpcUrl = required(env, "RELAYER_RPC_URL");
  const database = env.RELAYER_DB?.trim() || "runtime/relayer.sqlite";
  if (database !== ":memory:") {
    await mkdir(dirname(database), { recursive: true });
  }
  const store = new JobStore(database);
  const rpc = overrides.rpc ?? createKitRpcAdapter(rpcUrl);
  const executor = new KitTransactionExecutor(rpc);
  const authorityPath = env.RELAYER_AUTHORITY_KEYPAIR?.trim();
  const priorityFeeMicroLamports = optionalBigInt(env, "RELAYER_PRIORITY_FEE_MICROLAMPORTS") ?? 0n;
  const priorityFeeCapMicroLamports = optionalBigInt(env, "RELAYER_PRIORITY_FEE_CAP_MICROLAMPORTS");
  const maxFeeLamports = optionalBigInt(env, "RELAYER_MAX_FEE_LAMPORTS");
  if (
    priorityFeeCapMicroLamports !== undefined &&
    priorityFeeMicroLamports > priorityFeeCapMicroLamports
  ) {
    store.close();
    throw new RelayerConfigurationError("priority fee exceeds the configured cap");
  }
  let authorityAddress: string | null = null;
  let resolver: InstructionResolver | undefined;
  if (authorityPath) {
    const authority = await loadKeyPairSigner(authorityPath);
    authorityAddress = String(authority.address);
    resolver = createChainInstructionResolver({
      authority,
      playerSigners: overrides.playerSigners,
      priorityFeeMicroLamports,
      priorityFeeCapMicroLamports,
    });
  }
  const relayer = new Relayer({
    store,
    rpc,
    executor,
    resolver,
    maxFeeLamports,
  });
  return {
    store,
    relayer,
    authorityAddress,
    close: () => store.close(),
  };
}
