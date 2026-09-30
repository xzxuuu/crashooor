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

/**
 * Retries a read that the endpoint rate limited.
 *
 * A relayer issues many reads per job, and the public devnet endpoint rate limits
 * by rejecting them outright. Without this, one throttled read aborts a job that
 * may already have been broadcast, which is the worst possible place to find out:
 * the job looks failed and the transaction is on chain. Only rate limiting is
 * retried. A rejected transaction, a missing account and a malformed response are
 * answers, and retrying them would just turn a real failure into a slow one.
 */
async function withRateLimitRetry<T>(operation: () => Promise<T>): Promise<T> {
  let delay = 500;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const rateLimited =
        /rate limit/i.test(message) ||
        /429/.test(message) ||
        /Too Many Requests/i.test(message) ||
        /Connection rate limits/i.test(message);
      if (!rateLimited) throw error;
      if (attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 8_000);
    }
  }
  throw new Error("unreachable");
}

export class KitRpcAdapter implements SolanaRpcPort {
  constructor(private readonly rpc: KitRpc) {}

  async getLatestBlockhash(commitment: Commitment = "confirmed"): Promise<LatestBlockhash> {
    const response = await withRateLimitRetry(() =>
      this.rpc.getLatestBlockhash(commitmentOptions(commitment)).send(),
    );
    return unwrap<LatestBlockhash>(response);
  }

  async getBlockHeight(commitment: Commitment = "confirmed"): Promise<bigint> {
    return unwrap<bigint>(
      await withRateLimitRetry(() => this.rpc.getBlockHeight(commitmentOptions(commitment)).send()),
    );
  }

  async getSlot(commitment: Commitment = "confirmed"): Promise<bigint> {
    return unwrap<bigint>(
      await withRateLimitRetry(() => this.rpc.getSlot(commitmentOptions(commitment)).send()),
    );
  }

  async getSignatureStatuses(
    signatures: string[],
    searchHistory = true,
  ): Promise<Array<SignatureStatus | null>> {
    // The relayer polls this once per job per attempt, so it is the call most
    // likely to be throttled, and the one whose failure looks worst: the job has
    // already been broadcast at this point, so a throttled read makes a submitted
    // transaction look like a failed job.
    const response = await withRateLimitRetry(() =>
      this.rpc
        .getSignatureStatuses(signatures as Signature[], {
          searchTransactionHistory: searchHistory,
        })
        .send(),
    );
    return unwrap<Array<SignatureStatus | null>>(response);
  }

  // Deliberately not retried on a rate limit, unlike every read here. A send
  // that times out or is throttled may still land, and retrying it risks
  // submitting the same transaction twice. The relayer reconciles by signature
  // instead, which is the safe way to find out what happened.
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
    const response = await withRateLimitRetry(() =>
      this.rpc.getRecentPrioritizationFees(addresses as Address[]).send(),
    );
    return unwrap<PrioritizationFeeSample[]>(response);
  }

  async getSignaturesForAddress(
    address: string,
    limit = 100,
  ): Promise<Array<{ signature: string; slot: bigint; err: unknown }>> {
    const response = await withRateLimitRetry(() =>
      this.rpc.getSignaturesForAddress(address as Address, { limit }).send(),
    );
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
