import { afterEach, describe, expect, test } from "bun:test";
import { PROTOCOL_NAME, PROTOCOL_VERSION, type WireEnvelope } from "@crashooor/protocol";
import { EngineRuntime } from "../src/runtime";
import { createEngineServer, type EngineServer } from "../src/server";

type Client = {
  socket: WebSocket;
  received: unknown[];
  close: () => void;
};

let running: EngineServer | null = null;

async function start(): Promise<{ url: string; runtime: EngineRuntime }> {
  const runtime = new EngineRuntime({ now: () => 1_000 });
  const { server } = createEngineServer(runtime, { port: 0 });
  running = { server, shutdown: async () => undefined } as EngineServer;
  return { url: `ws://127.0.0.1:${server.port}`, runtime };
}

function connect(url: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const received: unknown[] = [];
    socket.addEventListener("message", (event: MessageEvent<string>) => {
      try {
        received.push(JSON.parse(event.data));
      } catch {
        received.push({ unparsable: event.data });
      }
    });
    socket.addEventListener("open", () =>
      resolve({ socket, received, close: () => socket.close() }),
    );
    socket.addEventListener("error", () => reject(new Error("socket failed")));
  });
}

async function collect(client: Client, count: number, timeoutMs = 2_000): Promise<unknown[]> {
  const deadline = Date.now() + timeoutMs;
  while (client.received.length < count && Date.now() < deadline) {
    await Bun.sleep(10);
  }
  return client.received;
}

function hello(clientId = "client-1", versions: number[] = [PROTOCOL_VERSION]): string {
  return JSON.stringify({
    protocol: PROTOCOL_NAME,
    v: PROTOCOL_VERSION,
    type: "hello",
    client_id: clientId,
    supported_versions: versions,
  });
}

function resume(streamId: string, lastSeq: string): string {
  return JSON.stringify({
    protocol: PROTOCOL_NAME,
    v: PROTOCOL_VERSION,
    type: "resume",
    stream_id: streamId,
    last_round_id: "1",
    last_seq: lastSeq,
    last_tick: 0,
  });
}

function errorsOf(messages: unknown[]): { code?: string; message?: string }[] {
  return messages
    .filter((message): message is WireEnvelope => (message as WireEnvelope)?.type === "error")
    .map((message) => message.data as { code?: string; message?: string });
}

describe("engine websocket server", () => {
  afterEach(async () => {
    await running?.shutdown();
    running?.server.stop(true);
    running = null;
  });

  test("completes the handshake before sending any data", async () => {
    const { url, runtime } = await start();
    const client = await connect(url);
    client.socket.send(hello());
    const messages = await collect(client, 2);
    const first = messages[0] as { type?: string; client_id?: string; stream_id?: string };
    expect(first.type).toBe("hello");
    expect(first.client_id).toBe("client-1");
    expect(first.stream_id).toBe(runtime.sequencer.streamId);
    const types = messages.map((message) => (message as { type?: string }).type);
    expect(types).toEqual(["hello"]);

    client.socket.send(resume(runtime.sequencer.streamId, "0"));
    const after = await collect(client, 3);
    expect(after.find((message) => (message as WireEnvelope).type === "snapshot")).toBeDefined();
    expect(after.slice(0, messages.length)).toEqual(messages);
    client.close();
  });

  test("reconciles the chain round off the observer's own read", async () => {
    // The controller is the only thing that was never told about the chain's round,
    // so without this the observer advanced real rounds on chain while the stream
    // reported no round at all. It reconciles inside the publisher rather than on a
    // timer of its own, because the observer has already read the chain to produce
    // the view and a second loop would spend the request budget getting the same
    // facts twice, which on a rate limited endpoint meant never reconciling at all.
    let reconcileCalls = 0;
    let published: (view: unknown) => void = () => undefined;
    const runtime = new EngineRuntime({ now: () => 1_000 });
    const { server } = createEngineServer(runtime, {
      port: 0,
      observerRuntime: {
        observer: { start: () => undefined, stop: () => undefined, isRunning: false, blocked: [] },
        reconciler: {
          reconcileFrom: async () => {
            reconcileCalls += 1;
            return { steps: [], roundId: null };
          },
        },
        stop: () => undefined,
        publish: () => undefined,
        onPublisher: (fn: (view: unknown) => void) => {
          published = fn;
        },
      } as never,
    });
    running = { server, shutdown: async () => undefined } as EngineServer;
    try {
      published({ house: null, round: null, bets: [], unixSeconds: 1_000 });
      await Bun.sleep(50);
      expect(reconcileCalls).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("a rejected reconcile does not take the publisher down with it", async () => {
    let published: (view: unknown) => void = () => undefined;
    const runtime = new EngineRuntime({ now: () => 1_000 });
    const { server } = createEngineServer(runtime, {
      port: 0,
      observerRuntime: {
        observer: { start: () => undefined, stop: () => undefined, isRunning: false, blocked: [] },
        reconciler: {
          reconcileFrom: async () => {
            throw new Error("rpc hiccup");
          },
        },
        stop: () => undefined,
        publish: () => undefined,
        onPublisher: (fn: (view: unknown) => void) => {
          published = fn;
        },
      } as never,
    });
    running = { server, shutdown: async () => undefined } as EngineServer;
    try {
      // The bankroll is applied after the reconcile, so a throw here must not stop
      // the figures the UI leads with from being published.
      expect(() =>
        published({ house: null, round: null, bets: [], unixSeconds: 1_000 }),
      ).not.toThrow();
      await Bun.sleep(50);
    } finally {
      server.stop(true);
    }
  });

  test("refuses a resume that arrives before the hello handshake", async () => {
    const { url, runtime } = await start();
    const client = await connect(url);
    client.socket.send(resume(runtime.sequencer.streamId, "5"));
    const messages = await collect(client, 2);
    expect(errorsOf(messages).some((error) => error.message === "hello must precede resume")).toBe(
      true,
    );
    expect(messages.some((message) => (message as WireEnvelope).type === "snapshot")).toBe(false);
    client.close();
  });

  test("refuses a resume for a stream it is not serving", async () => {
    const { url, runtime } = await start();
    const client = await connect(url);
    client.socket.send(hello());
    await collect(client, 2);
    client.socket.send(resume("some-other-stream", "5"));
    const messages = await collect(client, 4);
    expect(
      errorsOf(messages).some(
        (error) => error.message === "resume stream does not match active stream",
      ),
    ).toBe(true);
    expect(runtime.sequencer.streamId).not.toBe("some-other-stream");
    client.close();
  });

  test("rejects a hello that does not support the protocol version", async () => {
    const { url } = await start();
    const client = await connect(url);
    client.socket.send(hello("client-1", [PROTOCOL_VERSION + 99]));
    const messages = await collect(client, 3);
    expect(
      errorsOf(messages).some((error) => error.message === "unsupported protocol version"),
    ).toBe(true);
    client.close();
  });

  test("keeps the connection alive and reports garbage input", async () => {
    const { url } = await start();
    const client = await connect(url);
    client.socket.send(hello());
    const before = await collect(client, 1);
    expect(before[0]).toMatchObject({ type: "hello" });

    client.socket.send("{not json");
    client.socket.send(
      JSON.stringify({ protocol: PROTOCOL_NAME, v: PROTOCOL_VERSION, type: "nope" }),
    );
    client.socket.send(
      JSON.stringify({ protocol: PROTOCOL_NAME, v: PROTOCOL_VERSION, type: "resume" }),
    );
    const after = await collect(client, before.length + 3);
    const errors = errorsOf(after);
    expect(errors.length).toBeGreaterThanOrEqual(3);
    for (const error of errors) expect(error.code).toBe("INVALID_CLIENT_MESSAGE");
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
    client.close();
  });

  test("answers a ping with a heartbeat carrying both clocks", async () => {
    const { url } = await start();
    const client = await connect(url);
    client.socket.send(hello());
    await collect(client, 2);
    client.socket.send(
      JSON.stringify({
        protocol: PROTOCOL_NAME,
        v: PROTOCOL_VERSION,
        type: "ping",
        nonce: "abc",
        client_time_ms: 1_700_000_000_000,
      }),
    );
    const messages = await collect(client, 4);
    const beat = messages.find((message) => (message as WireEnvelope).type === "heartbeat") as
      | WireEnvelope
      | undefined;
    expect(beat).toBeDefined();
    expect(beat?.data.nonce).toBe("abc");
    expect(beat?.data.client_time_ms).toBe(1_700_000_000_000);
    expect(typeof beat?.data.server_time_ms).toBe("number");
    client.close();
  });

  test("replays a valid resume instead of a bare snapshot", async () => {
    const { url, runtime } = await start();
    const client = await connect(url);
    client.socket.send(hello());
    await collect(client, 2);
    client.socket.send(resume(runtime.sequencer.streamId, "12"));
    const messages = await collect(client, 3);
    const snapshot = messages.find(
      (message) => (message as WireEnvelope).type === "snapshot",
    ) as WireEnvelope;
    expect(snapshot.data.resumed_from_seq).toBe("12");
    client.close();
  });
});

describe("engine http routes", () => {
  afterEach(async () => {
    await running?.shutdown();
    running?.server.stop(true);
    running = null;
  });

  test("serves health and snapshot and 404s everything else", async () => {
    const runtime = new EngineRuntime({ now: () => 1_000 });
    const { server } = createEngineServer(runtime, { port: 0 });
    running = { server, shutdown: async () => undefined } as EngineServer;
    const base = `http://127.0.0.1:${server.port}`;

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    const body = (await health.json()) as { service: string; ok: boolean };
    expect(body).toMatchObject({ service: "engine", ok: true, chainObserver: false });

    const snapshot = await fetch(`${base}/snapshot`);
    expect(snapshot.status).toBe(200);
    const snapshotBody = (await snapshot.json()) as Record<string, unknown>;
    expect(snapshotBody).toHaveProperty("snapshot");
    expect(snapshotBody).toHaveProperty("bankroll");

    const missing = await fetch(`${base}/nope`);
    expect(missing.status).toBe(404);
  });
});
