import { Database, type SQLQueryBindings } from "bun:sqlite";

export type JobAction =
  | "initialize_seed_batch"
  | "commit_game_round"
  | "close_betting"
  | "finalize_round"
  | "place_bet"
  | "settle_cashout"
  | "expire_round"
  | "complete_round"
  | "refund_expired_round"
  | "deposit"
  | "request_withdraw"
  | "cancel_withdraw"
  | "withdraw";

export const JOB_ACTIONS: readonly JobAction[] = [
  "initialize_seed_batch",
  "commit_game_round",
  "close_betting",
  "finalize_round",
  "place_bet",
  "settle_cashout",
  "expire_round",
  "complete_round",
  "refund_expired_round",
  "deposit",
  "request_withdraw",
  "cancel_withdraw",
  "withdraw",
] as const;

export function isJobAction(value: unknown): value is JobAction {
  return typeof value === "string" && (JOB_ACTIONS as readonly string[]).includes(value);
}

export type JobStatus =
  | "pending"
  | "processing"
  | "submitted"
  | "confirmed"
  | "finalized"
  | "retry"
  | "expired_unknown"
  | "failed";

export type JobRecord = {
  idempotencyKey: string;
  action: JobAction;
  roundId: string | null;
  player: string | null;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  nextAttemptAt: number;
  signature: string | null;
  blockhash: string | null;
  lastValidBlockHeight: string | null;
  signedTransaction: string | null;
  observedSlot: string | null;
  confirmationStatus: string | null;
  errorCode: string | null;
  createdAt: number;
  updatedAt: number;
};

type JobRow = {
  idempotency_key: string;
  action: JobAction;
  round_id: string | null;
  player: string | null;
  payload: string;
  status: JobStatus;
  attempts: number;
  next_attempt_at: number;
  signature: string | null;
  blockhash: string | null;
  last_valid_block_height: string | null;
  signed_transaction: string | null;
  observed_slot: string | null;
  confirmation_status: string | null;
  error_code: string | null;
  created_at: number;
  updated_at: number;
};

type OutboxRow = { id: number; event_key: string; payload: string; claimed_at: number | null };

export type EnqueueJob = {
  idempotencyKey: string;
  action: JobAction;
  roundId?: bigint | number | null;
  player?: string | null;
  payload: Record<string, unknown>;
};

export class JobConflictError extends Error {
  readonly code = "job_conflict";

  constructor() {
    super("job conflicts with an existing idempotency or logical key");
    this.name = "JobConflictError";
  }
}

function rowToJob(row: JobRow): JobRecord {
  return {
    idempotencyKey: row.idempotency_key,
    action: row.action,
    roundId: row.round_id,
    player: row.player,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    signature: row.signature,
    blockhash: row.blockhash,
    lastValidBlockHeight: row.last_valid_block_height,
    signedTransaction: row.signed_transaction,
    observedSlot: row.observed_slot,
    confirmationStatus: row.confirmation_status,
    errorCode: row.error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function playerKey(player: string | null | undefined): string {
  return player ?? "__global__";
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  return value;
}

function samePayload(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  return JSON.stringify(canonicalize(left)) === JSON.stringify(canonicalize(right));
}

function sameJob(existing: JobRecord, input: EnqueueJob): boolean {
  return existing.action === input.action && samePayload(existing.payload, input.payload);
}

export class JobStore {
  readonly db: Database;

  constructor(filename = ":memory:") {
    this.db = new Database(filename);
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA foreign_keys = ON");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS jobs (
        idempotency_key TEXT PRIMARY KEY NOT NULL,
        action TEXT NOT NULL,
        round_id TEXT,
        player TEXT,
        player_key TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        signature TEXT,
        blockhash TEXT,
        last_valid_block_height TEXT,
        signed_transaction TEXT,
        observed_slot TEXT,
        confirmation_status TEXT,
        error_code TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS jobs_claim ON jobs(status, next_attempt_at, created_at);
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL,
        published_at INTEGER,
        claimed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS inbox (
        event_key TEXT PRIMARY KEY NOT NULL,
        payload TEXT NOT NULL,
        received_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transaction_attempts (
        signature TEXT PRIMARY KEY NOT NULL,
        idempotency_key TEXT NOT NULL,
        blockhash TEXT NOT NULL,
        last_valid_block_height TEXT NOT NULL,
        raw_transaction TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.db.run("DROP INDEX IF EXISTS jobs_action_round_player");
    try {
      this.db.run("ALTER TABLE outbox ADD COLUMN claimed_at INTEGER");
    } catch {}
  }

  private run(sql: string, bindings: SQLQueryBindings[] = []): void {
    this.db.run(sql, bindings);
  }

  private query<Row>(sql: string) {
    return this.db.query<Row, SQLQueryBindings[]>(sql);
  }

  enqueue(input: EnqueueJob, now = Date.now()): JobRecord {
    const roundId =
      input.roundId === undefined || input.roundId === null ? null : input.roundId.toString();
    const player = input.player ?? null;
    try {
      this.run(
        `INSERT INTO jobs (
          idempotency_key, action, round_id, player, player_key, payload, status,
          next_attempt_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        [
          input.idempotencyKey,
          input.action,
          roundId,
          player,
          playerKey(player),
          JSON.stringify(input.payload),
          now,
          now,
          now,
        ],
      );
    } catch {
      const existing = this.get(input.idempotencyKey);
      if (!existing) throw new Error("job uniqueness conflict could not be reconciled");
      if (!sameJob(existing, input)) throw new JobConflictError();
      // A job that failed has not done its work, so the same request arriving again
      // must be able to run it.
      //
      // Idempotency exists to stop the same work being done twice, not to make a key
      // permanently unusable. Treating a failure as though it were a success meant an
      // empty fee payer stalled one round for good: the observer kept asking for it,
      // the relayer kept handing back the failed job, and the chain never advanced
      // again even after the wallet was funded. A terminal success still returns as it
      // is, because that work really is done.
      if (existing.status === "failed") return this.requeueFailed(existing, now);
      return existing;
    }
    return this.get(input.idempotencyKey) as JobRecord;
  }

  findByLogicalKey(
    action: JobAction,
    roundId: string | null,
    player: string | null,
  ): JobRecord | null {
    const row = this.query<JobRow>(
      "SELECT * FROM jobs WHERE action = ? AND round_id IS ? AND player_key = ? LIMIT 1",
    ).get(action, roundId, playerKey(player));
    return row ? rowToJob(row) : null;
  }

  get(idempotencyKey: string): JobRecord | null {
    const row = this.query<JobRow>("SELECT * FROM jobs WHERE idempotency_key = ?").get(
      idempotencyKey,
    );
    return row ? rowToJob(row) : null;
  }

  claimNext(now = Date.now()): JobRecord | null {
    const row = this.query<JobRow>(
      "SELECT * FROM jobs WHERE (status IN ('pending', 'retry') OR (status = 'processing' AND next_attempt_at <= ?)) AND next_attempt_at <= ? ORDER BY created_at LIMIT 1",
    ).get(now, now);
    if (!row) return null;
    const result = this.db.run(
      "UPDATE jobs SET status = 'processing', attempts = attempts + 1, next_attempt_at = ?, updated_at = ? WHERE idempotency_key = ? AND next_attempt_at <= ? AND (status IN ('pending', 'retry') OR status = 'processing')",
      [now + 30_000, now, row.idempotency_key, now],
    );
    if (result.changes !== 1) return null;
    return this.get(row.idempotency_key);
  }

  claimSubmitted(now = Date.now()): JobRecord | null {
    const row = this.query<JobRow>(
      "SELECT * FROM jobs WHERE status IN ('submitted', 'confirmed') AND next_attempt_at <= ? ORDER BY updated_at LIMIT 1",
    ).get(now);
    if (!row) return null;
    const result = this.db.run(
      "UPDATE jobs SET next_attempt_at = ?, updated_at = ? WHERE idempotency_key = ? AND status IN ('submitted', 'confirmed') AND next_attempt_at = ?",
      [now + 1_000, now, row.idempotency_key, row.next_attempt_at],
    );
    if (result.changes !== 1) return null;
    return this.get(row.idempotency_key);
  }

  markSigned(
    job: JobRecord,
    signed: {
      signature: string;
      blockhash: string;
      lastValidBlockHeight: bigint;
      transaction: string;
    },
    now = Date.now(),
  ): JobRecord {
    this.run(
      `UPDATE jobs SET status = 'submitted', signature = ?, blockhash = ?, last_valid_block_height = ?, signed_transaction = ?, confirmation_status = 'unknown', next_attempt_at = ?, updated_at = ? WHERE idempotency_key = ?`,
      [
        signed.signature,
        signed.blockhash,
        signed.lastValidBlockHeight.toString(),
        signed.transaction,
        now,
        now,
        job.idempotencyKey,
      ],
    );
    this.run(
      `INSERT OR IGNORE INTO transaction_attempts (signature, idempotency_key, blockhash, last_valid_block_height, raw_transaction, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [
        signed.signature,
        job.idempotencyKey,
        signed.blockhash,
        signed.lastValidBlockHeight.toString(),
        signed.transaction,
        now,
      ],
    );
    return this.get(job.idempotencyKey) as JobRecord;
  }

  markSubmittedUnknown(job: JobRecord, errorCode: string, now = Date.now()): JobRecord {
    this.run(
      "UPDATE jobs SET status = 'submitted', error_code = ?, next_attempt_at = ?, updated_at = ? WHERE idempotency_key = ?",
      [errorCode, now + 1_000, now, job.idempotencyKey],
    );
    return this.get(job.idempotencyKey) as JobRecord;
  }

  markConfirmed(
    job: JobRecord,
    slot: bigint,
    status: "confirmed" | "finalized" = "confirmed",
    now = Date.now(),
  ): JobRecord {
    this.run(
      "UPDATE jobs SET status = ?, observed_slot = ?, confirmation_status = ?, updated_at = ? WHERE idempotency_key = ?",
      [status, slot.toString(), status, now, job.idempotencyKey],
    );
    return this.get(job.idempotencyKey) as JobRecord;
  }

  markFinalized(job: JobRecord, slot: bigint, now = Date.now()): JobRecord {
    return this.markConfirmed(job, slot, "finalized", now);
  }

  /**
   * Put a failed job back in the queue, clearing whatever the last attempt left.
   *
   * The attempt count is kept, because how many times something has been tried is worth
   * knowing; everything describing the failed attempt is cleared so nothing mistakes it
   * for a result.
   */
  private requeueFailed(job: JobRecord, now = Date.now()): JobRecord {
    this.run(
      `UPDATE jobs SET status = 'pending', next_attempt_at = ?, signature = NULL, blockhash = NULL,
         last_valid_block_height = NULL, signed_transaction = NULL, observed_slot = NULL,
         confirmation_status = NULL, error_code = NULL, updated_at = ?
       WHERE idempotency_key = ?`,
      [now, now, job.idempotencyKey],
    );
    return this.get(job.idempotencyKey) as JobRecord;
  }

  /**
   * Puts a job back in the queue to be built again from scratch.
   *
   * This exists because a transaction the chain rejected cannot be retried as it stands.
   * The signed bytes are the same bytes, so the same signature goes back and the program
   * rejects it for the same reason, every time, until the attempt budget runs out. What
   * actually changes between attempts is the chain's state, so the only way a retry can
   * succeed is a freshly built transaction on a fresh blockhash.
   *
   * That case is not hypothetical. commit_game_round for the round after a finalized one
   * raced the previous round's settlement, was rejected once, and the job was terminal:
   * the house had no active round and nothing would ever open one again, reported by
   * nothing at all. Rebuilding turns that into an ordinary retry.
   *
   * The chain's own reason is kept in error_code so the operator can still see why the
   * first attempt failed.
   */
  markRebuild(
    job: JobRecord,
    errorCode: string,
    nextAttemptAt: number,
    now = Date.now(),
  ): JobRecord {
    this.run(
      `UPDATE jobs SET status = 'retry', error_code = ?, signature = NULL, blockhash = NULL,
                       last_valid_block_height = NULL, signed_transaction = NULL,
                       next_attempt_at = ?, updated_at = ?
        WHERE idempotency_key = ?`,
      [errorCode, nextAttemptAt, now, job.idempotencyKey],
    );
    return this.get(job.idempotencyKey) as JobRecord;
  }

  markRetry(job: JobRecord, errorCode: string, nextAttemptAt: number, now = Date.now()): JobRecord {
    this.run(
      "UPDATE jobs SET status = 'retry', error_code = ?, next_attempt_at = ?, updated_at = ? WHERE idempotency_key = ?",
      [errorCode, nextAttemptAt, now, job.idempotencyKey],
    );
    return this.get(job.idempotencyKey) as JobRecord;
  }

  markExpiredUnknown(
    job: JobRecord,
    now = Date.now(),
    errorCode = "blockhash_expired_unknown",
  ): JobRecord {
    this.run(
      "UPDATE jobs SET status = 'expired_unknown', error_code = ?, updated_at = ? WHERE idempotency_key = ?",
      [errorCode, now, job.idempotencyKey],
    );
    return this.get(job.idempotencyKey) as JobRecord;
  }

  prepareReplacementAfterExpiry(
    job: JobRecord,
    nextAttemptAt: number,
    now = Date.now(),
  ): JobRecord {
    if (job.status !== "expired_unknown") {
      throw new Error("replacement is forbidden while the prior outcome is unknown");
    }
    this.run(
      `UPDATE jobs SET status = 'retry', signature = NULL, blockhash = NULL, last_valid_block_height = NULL,
       signed_transaction = NULL, observed_slot = NULL, confirmation_status = NULL,
       error_code = NULL, next_attempt_at = ?, updated_at = ? WHERE idempotency_key = ? AND status = 'expired_unknown'`,
      [nextAttemptAt, now, job.idempotencyKey],
    );
    return this.get(job.idempotencyKey) as JobRecord;
  }

  /**
   * The same replacement for a job that failed rather than one whose outcome is unknown.
   *
   * A failed job is safe to replace for a different reason: the chain said no, so nothing
   * landed, and there is no money to have moved. The obstacle was that nothing could
   * recover one, which is how a single rejected commit left the house with no active round
   * and no way to ever open another. The retry budget covers the common races; this covers
   * everything else, and it stays an explicit operator decision either way.
   */
  prepareReplacementAfterFailure(
    job: JobRecord,
    nextAttemptAt: number,
    now = Date.now(),
  ): JobRecord {
    if (job.status !== "failed") {
      throw new Error("replacement is only allowed for a failed job");
    }
    this.run(
      `UPDATE jobs SET status = 'retry', signature = NULL, blockhash = NULL, last_valid_block_height = NULL,
       signed_transaction = NULL, observed_slot = NULL, confirmation_status = NULL,
       next_attempt_at = ?, updated_at = ? WHERE idempotency_key = ? AND status = 'failed'`,
      [nextAttemptAt, now, job.idempotencyKey],
    );
    return this.get(job.idempotencyKey) as JobRecord;
  }

  markFailed(job: JobRecord, errorCode: string, now = Date.now()): JobRecord {
    this.run(
      "UPDATE jobs SET status = 'failed', error_code = ?, updated_at = ? WHERE idempotency_key = ?",
      [errorCode, now, job.idempotencyKey],
    );
    return this.get(job.idempotencyKey) as JobRecord;
  }

  /**
   * The most recent failures, newest first.
   *
   * Bounded on purpose: this feeds the health report, and a relayer that has been
   * failing keeps every failed job forever, so counting all of them is both unbounded
   * work and a number that only grows. What matters is that it is failing now and why.
   */
  recentFailures(limit = 5): JobRecord[] {
    const rows = this.query<JobRow>(
      "SELECT * FROM jobs WHERE status = 'failed' ORDER BY updated_at DESC LIMIT ?",
    ).all(limit);
    return rows.map(rowToJob);
  }

  countByStatus(status: JobStatus): number {
    const row = this.query<{ total: number }>(
      "SELECT COUNT(*) AS total FROM jobs WHERE status = ?",
    ).get(status);
    return row?.total ?? 0;
  }

  /**
   * Counts jobs of a status that changed within a window.
   *
   * A lifetime failure count cannot answer the question an operator actually has, which
   * is whether anything is broken now. Every bug this relayer ever had is still sitting
   * in that number forever, so a stack that has been healthy for a day still reports the
   * failures from the day before, which reads as a live problem and sends people to
   * investigate something already fixed.
   */
  countByStatusSince(status: JobStatus, sinceMs: number): number {
    const row = this.query<{ total: number }>(
      "SELECT COUNT(*) AS total FROM jobs WHERE status = ? AND updated_at >= ?",
    ).get(status, sinceMs);
    return row?.total ?? 0;
  }

  /**
   * Drops attempt rows for settled jobs older than a cutoff, and returns how many went.
   *
   * Every signed transaction is written twice: once in the job, which is what a retry
   * rebroadcasts from, and once here. This table is never read by anything, so it was
   * pure duplication that grew for the lifetime of the database with no bound and no way
   * to tell that it was happening.
   *
   * Only rows whose job has finalized are eligible, and the job itself is never touched.
   * That distinction is the whole safety argument: the job table is what makes a
   * duplicate enqueue idempotent, so pruning it could cause an action to run twice,
   * while this table is a record that can be dropped once nothing can retry.
   */
  pruneSettledAttempts(cutoffMs: number): number {
    const result = this.db.run(
      `DELETE FROM transaction_attempts
        WHERE created_at < ?
          AND idempotency_key IN (SELECT idempotency_key FROM jobs WHERE status = 'finalized')`,
      [cutoffMs],
    );
    return result.changes;
  }

  /** Row counts, so growth is visible instead of only felt. */
  counts(): { jobs: number; attempts: number } {
    const row = this.query<{ jobs: number; attempts: number }>(
      `SELECT (SELECT COUNT(*) FROM jobs) AS jobs,
              (SELECT COUNT(*) FROM transaction_attempts) AS attempts`,
    ).get();
    return { jobs: row?.jobs ?? 0, attempts: row?.attempts ?? 0 };
  }

  listByStatus(status: JobStatus): JobRecord[] {
    return this.query<JobRow>("SELECT * FROM jobs WHERE status = ? ORDER BY created_at")
      .all(status)
      .map(rowToJob);
  }

  recordOutbox(eventKey: string, payload: Record<string, unknown>): void {
    this.run(
      "INSERT OR IGNORE INTO outbox (event_key, payload, published_at) VALUES (?, ?, NULL)",
      [eventKey, JSON.stringify(payload)],
    );
  }

  claimOutbox(
    limit = 100,
    now = Date.now(),
  ): Array<{ id: number; eventKey: string; payload: Record<string, unknown> }> {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("outbox claim limit is invalid");
    const rows = this.query<OutboxRow>(
      "SELECT id, event_key, payload, claimed_at FROM outbox WHERE published_at IS NULL AND (claimed_at IS NULL OR claimed_at <= ?) ORDER BY id LIMIT ?",
    ).all(now, limit);
    const claimed: Array<{ id: number; eventKey: string; payload: Record<string, unknown> }> = [];
    for (const row of rows) {
      const result = this.db.run(
        "UPDATE outbox SET claimed_at = ? WHERE id = ? AND published_at IS NULL AND (claimed_at IS NULL OR claimed_at <= ?)",
        [now + 30_000, row.id, now],
      );
      if (result.changes === 1) {
        claimed.push({
          id: row.id,
          eventKey: row.event_key,
          payload: JSON.parse(row.payload) as Record<string, unknown>,
        });
      }
    }
    return claimed;
  }

  markOutboxPublished(id: number, now = Date.now()): void {
    this.run("UPDATE outbox SET published_at = ?, claimed_at = NULL WHERE id = ?", [now, id]);
  }

  hasInbox(eventKey: string): boolean {
    const row = this.query<{ event_key: string }>(
      "SELECT event_key FROM inbox WHERE event_key = ?",
    ).get(eventKey);
    return row !== null && row !== undefined;
  }

  recordInbox(eventKey: string, payload: Record<string, unknown>, now = Date.now()): boolean {
    const result = this.db.run(
      "INSERT OR IGNORE INTO inbox (event_key, payload, received_at) VALUES (?, ?, ?)",
      [eventKey, JSON.stringify(payload), now],
    );
    return result.changes === 1;
  }

  close(): void {
    this.db.close();
  }
}
