import type { RelayIntent } from "./observer";

export class RelayIntakeError extends Error {
  readonly code = "relay_intake_rejected";

  constructor(
    readonly status: number,
    detail: string,
  ) {
    super(`relay intake rejected with status ${status}: ${detail}`);
    this.name = "RelayIntakeError";
  }
}

export type RelayIntakeOptions = {
  baseUrl: string;
  adminToken?: string;
  fetchImpl?: typeof fetch;
};

/**
 * Pushes observer intents into the relayer's durable job queue. The relayer
 * owns idempotency, so a rejected duplicate is reported to the caller instead
 * of being retried blindly.
 */
export function createRelayIntake(
  options: RelayIntakeOptions,
): (intent: RelayIntent) => Promise<void> {
  const endpoint = `${options.baseUrl.replace(/\/$/, "")}/jobs`;
  const send = options.fetchImpl ?? fetch;
  return async (intent: RelayIntent) => {
    const response = await send(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.adminToken ? { authorization: `Bearer ${options.adminToken}` } : {}),
      },
      body: JSON.stringify({
        idempotencyKey: intent.idempotencyKey,
        action: intent.action,
        roundId: intent.roundId === null ? null : intent.roundId.toString(),
        player: intent.player,
        payload: intent.payload,
      }),
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new RelayIntakeError(response.status, detail.slice(0, 200));
    }
    const body = (await response.json()) as {
      job?: { idempotencyKey?: string; action?: string };
    };
    if (body.job?.idempotencyKey !== intent.idempotencyKey) {
      throw new RelayIntakeError(response.status, "the relayer acknowledged a different job");
    }
  };
}

export type RelayJobStatus = {
  status: string;
  signature: string | null;
  confirmationStatus: string | null;
};

/**
 * Reads a relayed job so the engine can require chain evidence before it
 * reveals anything. A job only counts once the relayer reports it finalized.
 */
export function createRelayJobReader(
  options: RelayIntakeOptions,
): (idempotencyKey: string) => Promise<RelayJobStatus | null> {
  const base = options.baseUrl.replace(/\/$/, "");
  const send = options.fetchImpl ?? fetch;
  return async (idempotencyKey) => {
    const response = await send(`${base}/jobs/${encodeURIComponent(idempotencyKey)}`, {
      headers: options.adminToken ? { authorization: `Bearer ${options.adminToken}` } : {},
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new RelayIntakeError(
        response.status,
        await response.text().then((text) => text.slice(0, 200)),
      );
    }
    const body = (await response.json()) as { job?: RelayJobStatus };
    return body.job ?? null;
  };
}
