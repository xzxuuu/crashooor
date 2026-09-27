import { describe, expect, test } from "bun:test";
import type { RelayIntent } from "../src/observer";
import { createRelayIntake, createRelayJobReader, RelayIntakeError } from "../src/relay-client";

const INTENT: RelayIntent = {
  idempotencyKey: "close_betting:7",
  action: "close_betting",
  roundId: 7n,
  player: null,
  payload: { roundId: "7" },
  reason: "the betting window elapsed",
};

describe("relay intake client", () => {
  test("posts an intent and accepts the acknowledged job", async () => {
    const received: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        received.push({ ...((await request.json()) as Record<string, unknown>) });
        return Response.json(
          {
            job: { idempotencyKey: INTENT.idempotencyKey, action: INTENT.action },
          },
          { status: 201 },
        );
      },
    });
    try {
      const intake = createRelayIntake({ baseUrl: `http://127.0.0.1:${server.port}/` });
      await intake(INTENT);
      expect(received).toHaveLength(1);
      expect(received[0]).toEqual({
        idempotencyKey: "close_betting:7",
        action: "close_betting",
        roundId: "7",
        player: null,
        payload: { roundId: "7" },
      });
    } finally {
      server.stop(true);
    }
  });

  test("sends the admin token when configured", async () => {
    const authorizations: Array<string | null> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        authorizations.push(request.headers.get("authorization"));
        return Response.json({ job: { idempotencyKey: INTENT.idempotencyKey } }, { status: 201 });
      },
    });
    try {
      const intake = createRelayIntake({
        baseUrl: `http://127.0.0.1:${server.port}`,
        adminToken: "secret",
      });
      await intake(INTENT);
      expect(authorizations).toEqual(["Bearer secret"]);
    } finally {
      server.stop(true);
    }
  });

  test("surfaces a rejected intake with the status and detail", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch() {
        return Response.json({ error: "invalid job action" }, { status: 400 });
      },
    });
    try {
      const intake = createRelayIntake({ baseUrl: `http://127.0.0.1:${server.port}` });
      let failure: unknown = null;
      try {
        await intake(INTENT);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(RelayIntakeError);
    } finally {
      server.stop(true);
    }
  });

  test("rejects an acknowledgement for a different job", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch() {
        return Response.json({ job: { idempotencyKey: "other" } }, { status: 201 });
      },
    });
    try {
      const intake = createRelayIntake({ baseUrl: `http://127.0.0.1:${server.port}` });
      await expect(intake(INTENT)).rejects.toBeInstanceOf(RelayIntakeError);
    } finally {
      server.stop(true);
    }
  });
});

describe("relay job reader", () => {
  test("reads a job by idempotency key", async () => {
    const requested: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        requested.push(new URL(request.url).pathname);
        return Response.json({
          job: { status: "finalized", signature: "sig-9", confirmationStatus: "finalized" },
        });
      },
    });
    try {
      const read = createRelayJobReader({ baseUrl: `http://127.0.0.1:${server.port}` });
      expect(await read("finalize_round:4")).toEqual({
        status: "finalized",
        signature: "sig-9",
        confirmationStatus: "finalized",
      });
      expect(requested).toEqual(["/jobs/finalize_round%3A4"]);
    } finally {
      server.stop(true);
    }
  });

  test("treats a missing job as no evidence", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch() {
        return Response.json({ error: "job not found" }, { status: 404 });
      },
    });
    try {
      const read = createRelayJobReader({ baseUrl: `http://127.0.0.1:${server.port}` });
      expect(await read("finalize_round:4")).toBeNull();
    } finally {
      server.stop(true);
    }
  });
});
