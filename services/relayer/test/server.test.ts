import { describe, expect, test } from "bun:test";
import { JobStore, Relayer, RelayerWorker } from "../src";
import { createRelayerServer } from "../src/server";

describe("relayer HTTP service", () => {
  test("enqueues and retrieves durable jobs", async () => {
    const store = new JobStore();
    const server = createRelayerServer(store, 0);
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "http-key",
          action: "close_betting",
          roundId: "4",
          payload: {},
        }),
      });
      expect(response.status).toBe(201);
      const jobResponse = await fetch(`http://127.0.0.1:${server.port}/jobs/http-key`);
      expect(jobResponse.status).toBe(200);
      const body = (await jobResponse.json()) as { job: { action: string } };
      expect(body.job.action).toBe("close_betting");
    } finally {
      server.stop(true);
      store.close();
    }
  });

  test("lets an operator requeue an unknown-outcome job and refuses anything else", async () => {
    // The system correctly refuses to retry a job whose outcome is unknown, because it
    // might have moved money. But with no way to make the call, such a job is a
    // permanent dead end that only a database edit can clear.
    const store = new JobStore();
    const server = createRelayerServer(store, 0, { adminToken: "secret" });
    try {
      const post = (key: string, path: string) =>
        fetch(`http://127.0.0.1:${server.port}/jobs/${key}${path}`, {
          method: "POST",
          headers: { authorization: "Bearer secret" },
        });

      store.enqueue({
        idempotencyKey: "settle_cashout:1:p",
        action: "settle_cashout",
        payload: {},
      });
      const done = store.get("settle_cashout:1:p");
      if (!done) throw new Error("expected job");
      store.markFinalized(done, 9n, 5);

      // A job that succeeded must never be requeued through this door.
      const refused = await post("settle_cashout%3A1%3Ap", "/requeue-unknown");
      expect(refused.status).toBe(409);

      store.enqueue({
        idempotencyKey: "settle_cashout:2:p",
        action: "settle_cashout",
        payload: {},
      });
      const unknown = store.get("settle_cashout:2:p");
      if (!unknown) throw new Error("expected job");
      store.markExpiredUnknown(unknown, 7);
      expect(store.get("settle_cashout:2:p")?.status).toBe("expired_unknown");

      const unauthorized = await fetch(
        `http://127.0.0.1:${server.port}/jobs/settle_cashout%3A2%3Ap/requeue-unknown`,
        { method: "POST" },
      );
      expect(unauthorized.status).toBe(401);

      const accepted = await post("settle_cashout%3A2%3Ap", "/requeue-unknown");
      expect(accepted.status).toBe(200);
      const body = (await accepted.json()) as {
        job: { status: string };
        operatorDecision: boolean;
      };
      expect(body.job.status).toBe("retry");
      expect(body.operatorDecision).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("reports failing jobs in health so a stalled relayer is not called healthy", async () => {
    // A relayer that cannot pay for the accounts it must create reports itself ready
    // while every job fails and the chain quietly stops advancing. That is how an
    // empty fee payer looks from outside: nothing anywhere says so.
    const store = new JobStore();
    const server = createRelayerServer(store, 0);
    try {
      const before = (await (await fetch(`http://127.0.0.1:${server.port}/health`)).json()) as {
        failedJobs: number;
        recentFailures: unknown[];
      };
      expect(before.failedJobs).toBe(0);
      expect(before.recentFailures).toEqual([]);

      store.enqueue({
        idempotencyKey: "commit_game_round:1",
        action: "commit_game_round",
        player: null,
        payload: {},
      });
      const job = store.get("commit_game_round:1");
      if (!job) throw new Error("expected job");
      store.markFailed(job, "insufficient_rent");

      const after = (await (await fetch(`http://127.0.0.1:${server.port}/health`)).json()) as {
        failedJobs: number;
        failedJobsLastHour: number;
        recentFailures: { action: string; errorCode: string | null }[];
      };
      expect(after.failedJobs).toBe(1);
      // A fresh failure is also inside the recent window, so the windowed count is what
      // an operator should read to decide whether anything is wrong right now.
      expect(after.failedJobsLastHour).toBe(1);
      expect(after.recentFailures[0]?.action).toBe("commit_game_round");
      expect(after.recentFailures[0]?.errorCode).toBe("insufficient_rent");
    } finally {
      server.stop(true);
    }
  });

  test("protects writes and redacts signed transaction bytes", async () => {
    const store = new JobStore();
    const server = createRelayerServer(store, 0, { adminToken: "secret" });
    try {
      const unauthorized = await fetch(`http://127.0.0.1:${server.port}/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "auth",
          action: "close_betting",
          payload: { seed: "private", amount: 1 },
        }),
      });
      expect(unauthorized.status).toBe(401);
      const authorized = await fetch(`http://127.0.0.1:${server.port}/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer secret" },
        body: JSON.stringify({
          idempotencyKey: "auth",
          action: "close_betting",
          payload: { seed: "private", amount: 1 },
        }),
      });
      expect(authorized.status).toBe(201);
      const conflict = await fetch(`http://127.0.0.1:${server.port}/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer secret" },
        body: JSON.stringify({
          idempotencyKey: "auth",
          action: "close_betting",
          payload: { seed: "different", amount: 1 },
        }),
      });
      expect(conflict.status).toBe(409);
      const job = store.get("auth");
      if (!job) throw new Error("expected job");
      store.markSigned(job, {
        signature: "sig",
        blockhash: "hash",
        lastValidBlockHeight: 10n,
        transaction: "signed-bytes",
      });
      const unauthorizedRead = await fetch(`http://127.0.0.1:${server.port}/jobs/auth`);
      expect(unauthorizedRead.status).toBe(401);
      const response = await fetch(`http://127.0.0.1:${server.port}/jobs/auth`, {
        headers: { authorization: "Bearer secret" },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { job: Record<string, unknown> };
      expect(body.job).not.toHaveProperty("signedTransaction");
      expect(body.job).not.toHaveProperty("blockhash");
      expect(body.job).not.toHaveProperty("lastValidBlockHeight");
      // The signature is reported. It is public chain data and the engine needs it as
      // the evidence that a finalization it requested actually landed; withholding it
      // left the engine unable to confirm any round, so no reveal was ever broadcast
      // for rounds the chain had in fact finalized.
      expect(body.job.signature).toBe("sig");
      expect((body.job.payload as Record<string, unknown>).seed).toBe("[redacted]");
      expect((body.job.payload as Record<string, unknown>).amount).toBe(1);
    } finally {
      server.stop(true);
      store.close();
    }
  });

  test("starts an injected worker", async () => {
    const store = new JobStore();
    let calls = 0;
    const worker = new RelayerWorker({
      relayer: {
        processNext: async () => {
          calls += 1;
          return null;
        },
      },
      pollIntervalMs: 60_000,
    });
    const server = createRelayerServer(store, 0, { worker });
    try {
      await Bun.sleep(0);
      const health = (await (await fetch(`http://127.0.0.1:${server.port}/health`)).json()) as {
        workerConfigured: boolean;
      };
      expect(health.workerConfigured).toBe(true);
      expect(calls).toBeGreaterThan(0);
    } finally {
      await worker.stop();
      server.stop(true);
      store.close();
    }
  });

  test("does not start a worker without an instruction resolver", async () => {
    const store = new JobStore();
    const relayer = new Relayer({
      store,
      rpc: {} as never,
      executor: { buildAndSign: async () => Promise.reject(new Error("unused")) },
    });
    store.enqueue({ idempotencyKey: "idle", action: "close_betting", roundId: 1n, payload: {} });
    const server = createRelayerServer(store, 0, { relayer });
    try {
      await Bun.sleep(30);
      const health = (await (await fetch(`http://127.0.0.1:${server.port}/health`)).json()) as {
        workerConfigured: boolean;
        instructionResolver: boolean;
      };
      expect(health.instructionResolver).toBe(false);
      expect(health.workerConfigured).toBe(false);
      expect(server.relayerWorker).toBeNull();
      expect(store.get("idle")?.status).toBe("pending");
      expect(store.get("idle")?.attempts).toBe(0);
    } finally {
      server.stop(true);
      store.close();
    }
  });

  test("requires a token for non-loopback hosts", () => {
    const store = new JobStore();
    expect(() => createRelayerServer(store, 0, { hostname: "0.0.0.0" })).toThrow("admin token");
    store.close();
  });

  test("rejects invalid actions and statuses", async () => {
    const store = new JobStore();
    const server = createRelayerServer(store, 0);
    try {
      const actionResponse = await fetch(`http://127.0.0.1:${server.port}/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "bad", action: "unknown", payload: {} }),
      });
      expect(actionResponse.status).toBe(400);
      const statusResponse = await fetch(`http://127.0.0.1:${server.port}/jobs?status=unknown`);
      expect(statusResponse.status).toBe(400);
    } finally {
      server.stop(true);
      store.close();
    }
  });
});
