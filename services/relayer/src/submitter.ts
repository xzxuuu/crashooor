import {
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type Instruction,
  isFullySignedTransaction,
  partiallySignTransactionWithSigners,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type TransactionSigner,
} from "@solana/kit";
import type { JobRecord, JobStore } from "./jobs";
import type { SignatureStatus, SolanaRpcPort } from "./rpc";

export type SignedTransaction = {
  transaction: string;
  signature: string;
  blockhash: string;
  lastValidBlockHeight: bigint;
};

export type BuildTransactionInput = {
  instructions: Instruction[];
  feePayer: TransactionSigner;
  signers: TransactionSigner[];
  priorityFeeMicroLamports?: bigint;
  priorityFeeCapMicroLamports?: bigint;
  computeUnitLimit?: number;
};

/**
 * A short, stable description of a transaction error as the chain reports it.
 *
 * Kept short because it is stored as an error code and compared as one, and because a
 * whole program's logs would be noise next to the single reason a job failed.
 */
export function describeChainError(err: unknown): string {
  if (typeof err === "string") return err.slice(0, 200);
  if (err === null || err === undefined) return "transaction_failed";
  try {
    // A BigInt replacer, because the chain's error objects carry 64 bit values and
    // plain JSON.stringify throws on those. That throw was caught and turned straight
    // back into "transaction_failed", so the very thing this was written to surface
    // was the thing being lost.
    const text = JSON.stringify(err, (_key, value: unknown) =>
      typeof value === "bigint" ? `${value.toString()}n` : value,
    );
    return text === undefined ? String(err).slice(0, 200) : text.slice(0, 200);
  } catch {
    return String(err).slice(0, 200);
  }
}

export class KitTransactionExecutor {
  constructor(private readonly rpc: SolanaRpcPort) {}

  async buildAndSign(input: BuildTransactionInput): Promise<SignedTransaction> {
    const latest = await this.rpc.getLatestBlockhash("confirmed");
    const priorityFee = input.priorityFeeMicroLamports ?? 0n;
    if (
      input.priorityFeeCapMicroLamports !== undefined &&
      priorityFee > input.priorityFeeCapMicroLamports
    ) {
      throw new Error("priority fee exceeds configured cap");
    }
    const withFeePayer = setTransactionMessageFeePayer(
      input.feePayer.address,
      createTransactionMessage({ version: 0 }),
    );
    const withLifetime = setTransactionMessageLifetimeUsingBlockhash(
      {
        blockhash: latest.blockhash as Blockhash,
        lastValidBlockHeight: latest.lastValidBlockHeight,
      },
      withFeePayer,
    );
    const withInstructions = appendTransactionMessageInstructions(input.instructions, withLifetime);
    const withLimit = setTransactionMessageComputeUnitLimit(
      input.computeUnitLimit ?? 400_000,
      withInstructions,
    );
    const withPrice = setTransactionMessageComputeUnitPrice(priorityFee, withLimit);
    const transaction = compileTransaction(withPrice);
    const signers = input.signers as Parameters<typeof partiallySignTransactionWithSigners>[0];
    const signed = await partiallySignTransactionWithSigners(signers, transaction);
    if (!isFullySignedTransaction(signed)) {
      throw new Error("transaction is missing a required signature");
    }
    return {
      transaction: getBase64EncodedWireTransaction(signed),
      signature: getSignatureFromTransaction(signed),
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight,
    };
  }
}

export type TransactionExecutor = {
  buildAndSign(input: BuildTransactionInput): Promise<SignedTransaction>;
};

export type InstructionResolver = {
  resolve(job: JobRecord): Promise<BuildTransactionInput>;
};

export class RelayerResolverUnavailableError extends Error {
  readonly code = "relay_resolver_unavailable";

  constructor() {
    super("relay resolver unavailable: signer and account dependencies are not configured");
    this.name = "RelayerResolverUnavailableError";
  }
}

export class UnavailableInstructionResolver implements InstructionResolver {
  async resolve(): Promise<BuildTransactionInput> {
    throw new RelayerResolverUnavailableError();
  }
}

export type RelayerOptions = {
  store: JobStore;
  rpc: SolanaRpcPort;
  executor: TransactionExecutor;
  resolver?: InstructionResolver;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  maxFeeLamports?: bigint;
};

function retryDelay(attempt: number, random = Math.random): number {
  const ceiling = Math.min(30_000, 100 * 2 ** Math.min(attempt, 8));
  return Math.floor(random() * ceiling);
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof Error) {
    return /timeout|429|503|502|504|temporar|connection|socket|rate|already processed|duplicate/i.test(
      error.message,
    );
  }
  return false;
}

/**
 * How many times a transaction the chain rejected is rebuilt before the job is terminal.
 *
 * Small on purpose. The point is to ride out a race with the previous round, not to keep
 * paying fees for something that will never land, so the budget is spent in about a minute
 * and anything still failing after that is treated as the real answer.
 */
const MAX_ONCHAIN_ATTEMPTS = 5;

export class Relayer {
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly resolver: InstructionResolver;

  get hasInstructionResolver(): boolean {
    return !(this.resolver instanceof UnavailableInstructionResolver);
  }

  constructor(private readonly options: RelayerOptions) {
    this.resolver = options.resolver ?? new UnavailableInstructionResolver();
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  async processNext(): Promise<JobRecord | null> {
    const job =
      this.options.store.claimSubmitted(this.now()) ?? this.options.store.claimNext(this.now());
    if (!job) return null;
    return this.processJob(job);
  }

  async processJob(job: JobRecord): Promise<JobRecord> {
    let current = job;
    if (
      current.status === "expired_unknown" ||
      current.status === "failed" ||
      current.status === "finalized"
    ) {
      return current;
    }
    if (current.signature && current.signedTransaction) {
      return this.reconcileAndRebroadcast(current);
    }
    let signedPrepared = false;
    try {
      const buildInput = await this.resolver.resolve(current);
      if (
        this.options.maxFeeLamports !== undefined &&
        buildInput.priorityFeeMicroLamports !== undefined &&
        buildInput.priorityFeeMicroLamports > this.options.maxFeeLamports
      ) {
        throw new Error("priority fee exceeds configured cap");
      }
      const signed = await this.options.executor.buildAndSign(buildInput);
      current = this.options.store.markSigned(current, signed, this.now());
      signedPrepared = true;
      const returnedSignature = await this.options.rpc.sendTransaction(signed.transaction, {
        encoding: "base64",
        skipPreflight: true,
        preflightCommitment: "confirmed",
        maxRetries: 0,
      });
      if (returnedSignature !== signed.signature) {
        return this.options.store.markSubmittedUnknown(
          current,
          "signature_mismatch_unknown",
          this.now(),
        );
      }
      return current;
    } catch (error) {
      if (signedPrepared) {
        return this.options.store.markSubmittedUnknown(
          current,
          "broadcast_outcome_unknown",
          this.now(),
        );
      }
      if (!isRetryableError(error)) {
        return this.options.store.markFailed(
          current,
          error instanceof Error ? error.message : "transaction_build_failed",
          this.now(),
        );
      }
      const delay = retryDelay(current.attempts);
      await this.sleep(delay);
      return this.options.store.markRetry(
        current,
        "transient_rpc_or_signing_error",
        this.now() + delay,
        this.now(),
      );
    }
  }

  async reconcileAndRebroadcast(job: JobRecord): Promise<JobRecord> {
    if (!job.signature || !job.signedTransaction) {
      return this.options.store.markRetry(
        job,
        "missing_signed_transaction",
        this.now() + 1_000,
        this.now(),
      );
    }
    let statuses: Array<SignatureStatus | null>;
    try {
      statuses = await this.options.rpc.getSignatureStatuses([job.signature], true);
    } catch {
      return this.options.store.markRetry(
        job,
        "signature_status_unavailable",
        this.now() + 1_000,
        this.now(),
      );
    }
    const status = statuses[0];
    if (status?.err) {
      // The chain's own reason, not a generic label.
      //
      // Every on-chain failure was recorded as "transaction_failed", which says the
      // transaction failed and nothing about why. A rejected finalize_round is
      // indistinguishable from a rejected deposit, and the program's custom error code
      // is the only thing that distinguishes a bad reveal from a bad account from a
      // timing problem. It cost a long investigation to find this, and any operator
      // hitting it would have no way to get further.
      const reason = describeChainError(status.err);
      // Whether a rejection is permanent or merely early depends on chain state that moves
      // on its own: a commit that raced the previous round's settlement is rejected once and
      // accepted on a later attempt, and a reveal built against a seed the round has not
      // committed yet is the same shape. Rebuilt and retried a bounded number of times,
      // then terminal, so a deterministic failure still stops.
      if (job.attempts < MAX_ONCHAIN_ATTEMPTS) {
        const delay = retryDelay(job.attempts);
        console.warn(
          `[relayer] ${job.action} ${job.idempotencyKey} rejected on chain (attempt ${job.attempts}): ${reason}. Rebuilding and retrying in ${Math.round(delay / 1000)}s`,
        );
        return this.options.store.markRebuild(job, reason, this.now() + delay, this.now());
      }
      console.warn(`[relayer] ${job.action} ${job.idempotencyKey} failed on chain: ${reason}`);
      return this.options.store.markFailed(job, reason, this.now());
    }
    if (status?.confirmationStatus === "finalized") {
      return this.options.store.markFinalized(job, status.slot ?? 0n, this.now());
    }
    if (status?.confirmationStatus === "confirmed") {
      return this.options.store.markConfirmed(job, status.slot ?? 0n, "confirmed", this.now());
    }
    let blockHeight: bigint;
    try {
      blockHeight = await this.options.rpc.getBlockHeight("confirmed");
    } catch {
      return this.options.store.markRetry(
        job,
        "block_height_unavailable",
        this.now() + 1_000,
        this.now(),
      );
    }
    if (job.lastValidBlockHeight !== null && blockHeight > BigInt(job.lastValidBlockHeight)) {
      return this.options.store.markExpiredUnknown(job, this.now());
    }
    try {
      const returnedSignature = await this.options.rpc.sendTransaction(job.signedTransaction, {
        encoding: "base64",
        skipPreflight: true,
        preflightCommitment: "confirmed",
        maxRetries: 0,
      });
      if (returnedSignature !== job.signature) {
        return this.options.store.markSubmittedUnknown(
          job,
          "rebroadcast_signature_mismatch_unknown",
          this.now(),
        );
      }
    } catch (error) {
      if (!isRetryableError(error)) {
        return this.options.store.markFailed(job, "rebroadcast_failed", this.now());
      }
    }
    return job;
  }

  async requeueAfterExpiry(job: JobRecord, allowReplacement = false): Promise<JobRecord> {
    if (!allowReplacement) {
      throw new Error(
        "replacement requires an explicit operator decision after chain reconciliation",
      );
    }
    if (job.status !== "expired_unknown") {
      throw new Error("only an expired-unknown job can be explicitly requeued");
    }
    return this.options.store.prepareReplacementAfterExpiry(job, this.now() + 1_000, this.now());
  }
}
