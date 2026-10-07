import { timingSafeEqual } from "node:crypto";
import {
  isJobAction,
  JOB_ACTIONS,
  type JobAction,
  JobConflictError,
  type JobRecord,
  type JobStatus,
  type JobStore,
} from "./jobs";
import { createRelayerRuntime, RelayerConfigurationError } from "./runtime";
import type { Relayer } from "./submitter";

/**
 * How long a settled attempt row is kept. The job row it belongs to is kept forever, so
 * this bounds a duplicate log rather than any record of what happened.
 */
const ATTEMPT_RETENTION_MS = 24 * 3_600_000;

import { RelayerWorker } from "./worker";

const _ACTIONS = new Set<string>(JOB_ACTIONS);
const STATUSES = new Set<JobStatus>([
  "pending",
  "processing",
  "submitted",
  "confirmed",
  "finalized",
  "retry",
  "expired_unknown",
  "failed",
]);

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

function errorResponse(message: string, status: number): Response {
  return jsonResponse({ error: message }, status);
}

export type RelayerServerOptions = {
  adminToken?: string;
  hostname?: string;
  allowInsecureDevelopment?: boolean;
  relayer?: Relayer;
  worker?: RelayerWorker;
  workerPollIntervalMs?: number;
  /** Used only to read the authority's balance for health. */
  rpcUrl?: string;
  authorityAddress?: string | null;
};

/**
 * The job as reported over HTTP.
 *
 * The signed transaction, blockhash and block height are withheld because they are
 * bulky and carry no information a caller acts on. The signature is kept: it is
 * public chain data, and the engine needs it as the evidence that a finalization it
 * asked for actually landed. Withholding it left the reconciler unable to confirm
 * any round, so no round was ever finalized in the engine's own state, no
 * round_finalized was ever broadcast, and the stream showed no reveal for any round
 * the chain had in fact finalized.
 */
type PublicJob = Omit<
  JobRecord,
  "payload" | "blockhash" | "lastValidBlockHeight" | "signedTransaction"
> & { payload: Record<string, unknown> };

function redactPayload(value: unknown, key = ""): unknown {
  if (/(commitment|mnemonic|private|proof|raw|secret|seed|signature|transaction)/i.test(key)) {
    return "[redacted]";
  }
  if (Array.isArray(value)) return value.map((entry) => redactPayload(entry));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entry]) => [entryKey, redactPayload(entry, entryKey)]),
    );
  }
  return value;
}

function publicJob(job: JobRecord): PublicJob {
  const { payload, blockhash, lastValidBlockHeight, signedTransaction, ...output } = job;
  void blockhash;
  void lastValidBlockHeight;
  void signedTransaction;
  return { ...output, payload: redactPayload(payload) as Record<string, unknown> };
}

function authorized(request: Request, token: string | undefined): boolean {
  if (!token) return true;
  const authorization = request.headers.get("authorization");
  const header = authorization?.startsWith("Bearer ")
    ? authorization.slice(7)
    : request.headers.get("x-admin-token");
  if (!header) return false;
  const expected = Buffer.from(token);
  const supplied = Buffer.from(header);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export type RelayerHttpServer = ReturnType<typeof Bun.serve> & {
  relayerWorker: RelayerWorker | null;
};

/** Rent for one GameRound account, which is what a round costs the authority to open. */
const ROUND_ACCOUNT_RENT_LAMPORTS = 6_121_400n;

async function feePayerState(
  authorityAddress: string | null | undefined,
  rpcUrl: string | undefined,
): Promise<{
  address: string | null;
  balanceLamports: string | null;
  roundsRemaining: number | null;
  canFundRound: boolean | null;
}> {
  const address = authorityAddress ?? null;
  if (address === null || rpcUrl === undefined) {
    return { address, balanceLamports: null, roundsRemaining: null, canFundRound: null };
  }
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getBalance",
        params: [address, { commitment: "confirmed" }],
      }),
    });
    const body = (await response.json()) as { result?: { value?: number } };
    const lamports = BigInt(body.result?.value ?? 0);
    const rounds = Number(lamports / ROUND_ACCOUNT_RENT_LAMPORTS);
    return {
      address,
      balanceLamports: lamports.toString(),
      roundsRemaining: rounds,
      canFundRound: rounds > 0,
    };
  } catch {
    // Health that cannot answer this is still health that answers the rest.
    return { address, balanceLamports: null, roundsRemaining: null, canFundRound: null };
  }
}

export function createRelayerServer(
  store: JobStore,
  port = Number(Bun.env.RELAYER_PORT ?? 8788),
  options: RelayerServerOptions = {},
) {
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error("relayer port is invalid");
  const adminToken = options.adminToken ?? Bun.env.RELAYER_ADMIN_TOKEN;
  const hostname = options.hostname ?? Bun.env.RELAYER_HOST ?? "127.0.0.1";
  const allowInsecureDevelopment =
    options.allowInsecureDevelopment ?? Bun.env.RELAYER_INSECURE_DEVELOPMENT === "1";
  if (
    !adminToken &&
    !["127.0.0.1", "localhost", "::1"].includes(hostname) &&
    !allowInsecureDevelopment
  ) {
    throw new Error("admin token is required for non-loopback relayer hosts");
  }
  const configuredRelayer = options.relayer;
  const executable = configuredRelayer?.hasInstructionResolver === true;
  const worker =
    options.worker ??
    (executable && configuredRelayer
      ? new RelayerWorker({
          relayer: configuredRelayer,
          pollIntervalMs: options.workerPollIntervalMs,
          onMaintenance: () => {
            const removed = store.pruneSettledAttempts(Date.now() - ATTEMPT_RETENTION_MS);
            if (removed > 0) {
              console.log(`relayer: pruned ${removed} settled attempt rows`);
            }
          },
        })
      : undefined);
  worker?.start();
  const server = Bun.serve({
    hostname,
    port,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/health" && request.method === "GET") {
        const ready = worker !== undefined;
        return jsonResponse(
          {
            ok: ready,
            service: "relayer",
            workerConfigured: ready,
            instructionResolver: options.relayer?.hasInstructionResolver ?? false,
            // A relayer that cannot pay for an account it has to create reports
            // itself healthy while the chain quietly stops advancing: the observer
            // keeps enqueueing, every job fails, and nothing anywhere says so. The
            // status code is deliberately left alone, because the usual cause is an
            // empty fee payer and restarting does not fix that.
            // Both numbers, because they answer different questions. The recent one is
            // what is wrong now; the lifetime one is what has ever gone wrong, and is
            // only useful next to the recent one rather than instead of it.
            failedJobs: store.countByStatus("failed"),
            failedJobsLastHour: store.countByStatusSince("failed", Date.now() - 3_600_000),
            /**
             * The fee payer's balance, because a drained one is the most common reason a
             * round stops opening and the chain says nothing useful about it. Every round
             * creates an account the authority pays rent for, so the wallet drains at a
             * rate nothing displays, and the failure arrives as a bare custom error code
             * with no mention of money. Here it is next to the failure count it explains.
             */
            feePayer: await feePayerState(options.authorityAddress, options.rpcUrl),
            // Growth is only a problem if nobody can see it coming.
            ...store.counts(),
            recentFailures: store.recentFailures().map((job) => ({
              idempotencyKey: job.idempotencyKey,
              action: job.action,
              errorCode: job.errorCode,
            })),
          },
          ready ? 200 : 503,
        );
      }
      if (url.pathname === "/jobs" && request.method === "GET") {
        if (!authorized(request, adminToken))
          return errorResponse("admin authorization required", 401);
        const requestedStatus = url.searchParams.get("status") ?? "pending";
        if (!STATUSES.has(requestedStatus as JobStatus))
          return errorResponse("invalid job status", 400);
        return jsonResponse({
          jobs: store.listByStatus(requestedStatus as JobStatus).map(publicJob),
        });
      }
      if (url.pathname === "/jobs" && request.method === "POST") {
        if (!authorized(request, adminToken))
          return errorResponse("admin authorization required", 401);
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return errorResponse("request body must be JSON", 400);
        }
        if (!isRecord(body)) return errorResponse("request body must be an object", 400);
        const action = body.action;
        const idempotencyKey = body.idempotencyKey;
        const payload = body.payload;
        if (!isJobAction(action)) {
          return errorResponse("invalid job action", 400);
        }
        if (
          typeof idempotencyKey !== "string" ||
          idempotencyKey.length < 1 ||
          idempotencyKey.length > 256
        ) {
          return errorResponse("invalid idempotency key", 400);
        }
        if (!isRecord(payload)) return errorResponse("payload must be an object", 400);
        const roundId = body.roundId;
        let normalizedRoundId: bigint | number | null | undefined;
        if (roundId === undefined || roundId === null) {
          normalizedRoundId = roundId;
        } else if (typeof roundId === "number" && Number.isSafeInteger(roundId) && roundId >= 0) {
          normalizedRoundId = roundId;
        } else if (typeof roundId === "string" && /^(0|[1-9][0-9]*)$/.test(roundId)) {
          normalizedRoundId = BigInt(roundId);
        } else {
          return errorResponse("roundId must be a non-negative integer", 400);
        }
        const player = body.player;
        if (player !== undefined && player !== null && typeof player !== "string") {
          return errorResponse("player must be a string or null", 400);
        }
        let job: JobRecord;
        try {
          job = store.enqueue({
            idempotencyKey,
            action: action as JobAction,
            roundId: normalizedRoundId,
            player: player as string | null | undefined,
            payload,
          });
        } catch (error) {
          if (error instanceof JobConflictError) {
            return errorResponse(error.message, 409);
          }
          throw error;
        }
        return jsonResponse({ job: publicJob(job), workerConfigured: worker !== undefined }, 201);
      }
      const match = url.pathname.match(/^\/jobs\/([^/]+)$/);
      if (match && request.method === "GET") {
        if (!authorized(request, adminToken))
          return errorResponse("admin authorization required", 401);
        let key: string;
        try {
          key = decodeURIComponent(match[1]);
        } catch {
          return errorResponse("invalid job key", 400);
        }
        const job = store.get(key);
        return job ? jsonResponse({ job: publicJob(job) }) : errorResponse("job not found", 404);
      }
      const requeue = url.pathname.match(/^\/jobs\/([^/]+)\/requeue-unknown$/);
      if (requeue && request.method === "POST") {
        if (!authorized(request, adminToken))
          return errorResponse("admin authorization required", 401);
        let key: string;
        try {
          key = decodeURIComponent(requeue[1]);
        } catch {
          return errorResponse("invalid job key", 400);
        }
        const job = store.get(key);
        if (!job) return errorResponse("job not found", 404);
        // Deliberately narrow. This is only for a job whose outcome is unknown, and
        // only when an operator has reconciled the chain and decided the prior attempt
        // did not land.
        //
        // The system refuses to make this call on its own, which is right: an unknown
        // outcome on a job that moves money must not be retried automatically, because
        // it might have landed. But without a way to make the call at all, such a job
        // is a permanent dead end that only a database edit can clear. This is that
        // way, and it says in as many words that it is the operator's decision.
        if (job.status === "expired_unknown") {
          const replaced = store.prepareReplacementAfterExpiry(job, Date.now() + 1_000);
          return jsonResponse({ job: publicJob(replaced), operatorDecision: true });
        }
        if (job.status === "failed") {
          // Safe in a way the unknown case is not: the chain rejected the transaction, so
          // nothing landed. Still an operator's call, because it is the only way back from
          // a job whose retry budget ran out.
          const replaced = store.prepareReplacementAfterFailure(job, Date.now() + 1_000);
          return jsonResponse({ job: publicJob(replaced), operatorDecision: true });
        }
        return errorResponse(
          `only an expired-unknown or failed job can be requeued, and this one is ${job.status}`,
          409,
        );
      }
      return errorResponse("not found", 404);
    },
  });
  const result = server as RelayerHttpServer;
  result.relayerWorker = worker ?? null;
  return result;
}

if (import.meta.main) {
  if (!Bun.env.RELAYER_RPC_URL) {
    throw new RelayerConfigurationError("RELAYER_RPC_URL is required to start the relayer");
  }
  const runtime = await createRelayerRuntime(Bun.env);
  const server = createRelayerServer(runtime.store, Number(Bun.env.RELAYER_PORT ?? 8788), {
    relayer: runtime.relayer,
    rpcUrl: Bun.env.RELAYER_RPC_URL,
    authorityAddress: runtime.authorityAddress,
  });
  if (!runtime.relayer.hasInstructionResolver) {
    console.warn(
      "relayer started without RELAYER_AUTHORITY_KEYPAIR: job execution is disabled until a signer is configured",
    );
  }
  let closed = false;
  const shutdown = () => {
    if (closed) return;
    closed = true;
    void (async () => {
      await server.relayerWorker?.stop();
      server.stop(true);
      runtime.close();
    })();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
