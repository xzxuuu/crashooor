import type { Address, Base64EncodedWireTransaction, Signature } from "@solana/kit";
import { createSolanaRpc } from "@solana/kit";

export type Commitment = "processed" | "confirmed" | "finalized";

export type LatestBlockhash = {
  blockhash: string;
  lastValidBlockHeight: bigint;
};

export type SignatureStatus = {
  slot: bigint | null;
  confirmations: bigint | null;
  err: unknown;
  confirmationStatus: Commitment | null;
};

export type PrioritizationFeeSample = {
  slot: bigint;
  prioritizationFee: bigint;
};

export type SolanaRpcPort = {
  getLatestBlockhash(commitment?: Commitment): Promise<LatestBlockhash>;
  getBlockHeight(commitment?: Commitment): Promise<bigint>;
  getSlot(commitment?: Commitment): Promise<bigint>;
  getSignatureStatuses(
    signatures: string[],
    searchHistory?: boolean,
  ): Promise<Array<SignatureStatus | null>>;
  sendTransaction(transaction: string, options?: Record<string, unknown>): Promise<string>;
  getTransaction(signature: string): Promise<unknown>;
  getRecentPrioritizationFees(addresses?: string[]): Promise<PrioritizationFeeSample[]>;
  getSignaturesForAddress(
    address: string,
    limit?: number,
  ): Promise<Array<{ signature: string; slot: bigint; err: unknown }>>;
  getAccountInfo(address: string, commitment?: Commitment): Promise<unknown>;
};

type KitRpc = ReturnType<typeof createSolanaRpc>;

function unwrap<T>(response: unknown): T {
  if (typeof response === "object" && response !== null && "value" in response) {
    return (response as { value: T }).value;
  }
  return response as T;
}

function commitmentOptions(commitment: Commitment): { commitment: Commitment } {
  return { commitment };
}

export class KitRpcAdapter implements SolanaRpcPort {
  constructor(private readonly rpc: KitRpc) {}

  async getLatestBlockhash(commitment: Commitment = "confirmed"): Promise<LatestBlockhash> {
    const response = await this.rpc.getLatestBlockhash(commitmentOptions(commitment)).send();
    return unwrap<LatestBlockhash>(response);
  }

  async getBlockHeight(commitment: Commitment = "confirmed"): Promise<bigint> {
    return unwrap<bigint>(await this.rpc.getBlockHeight(commitmentOptions(commitment)).send());
  }

  async getSlot(commitment: Commitment = "confirmed"): Promise<bigint> {
    return unwrap<bigint>(await this.rpc.getSlot(commitmentOptions(commitment)).send());
  }

  async getSignatureStatuses(
    signatures: string[],
    searchHistory = true,
  ): Promise<Array<SignatureStatus | null>> {
    const response = await this.rpc
      .getSignatureStatuses(signatures as Signature[], { searchTransactionHistory: searchHistory })
      .send();
    return unwrap<Array<SignatureStatus | null>>(response);
  }

  async sendTransaction(
    transaction: string,
    options: Record<string, unknown> = {},
  ): Promise<string> {
    const response = await this.rpc
      .sendTransaction(transaction as Base64EncodedWireTransaction, {
        encoding: "base64",
        skipPreflight: true,
        preflightCommitment: "confirmed",
        maxRetries: 0n,
        ...options,
      })
      .send();
    return unwrap<string>(response);
  }

  async getTransaction(signature: string): Promise<unknown> {
    return unwrap<unknown>(
      await this.rpc
        .getTransaction(signature as Signature, {
          encoding: "base64",
          maxSupportedTransactionVersion: 1,
        })
        .send(),
    );
  }

  async getRecentPrioritizationFees(addresses: string[] = []): Promise<PrioritizationFeeSample[]> {
    const response = await this.rpc.getRecentPrioritizationFees(addresses as Address[]).send();
    return unwrap<PrioritizationFeeSample[]>(response);
  }

  async getSignaturesForAddress(
    address: string,
    limit = 100,
  ): Promise<Array<{ signature: string; slot: bigint; err: unknown }>> {
    const response = await this.rpc.getSignaturesForAddress(address as Address, { limit }).send();
    return unwrap<Array<{ signature: string; slot: bigint; err: unknown }>>(response);
  }

  async getAccountInfo(address: string, commitment: Commitment = "confirmed"): Promise<unknown> {
    const response = await this.rpc
      .getAccountInfo(address as Address, {
        encoding: "base64",
        ...commitmentOptions(commitment),
      })
      .send();
    return unwrap<unknown>(response);
  }
}

export function createKitRpcAdapter(rpcUrl: string): KitRpcAdapter {
  return new KitRpcAdapter(createSolanaRpc(rpcUrl));
}

export function cappedPriorityFee(
  samples: readonly PrioritizationFeeSample[],
  cap: bigint,
  percentile = 80,
): bigint {
  if (cap <= 0n) throw new Error("priority fee cap must be positive");
  if (!Number.isFinite(percentile) || percentile <= 0 || percentile > 100) {
    throw new Error("priority fee percentile is invalid");
  }
  const fees = samples
    .map((sample) => sample.prioritizationFee)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  if (fees.length === 0) return 0n;
  const index = Math.min(
    fees.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * fees.length) - 1),
  );
  return fees[index] < cap ? fees[index] : cap;
}
