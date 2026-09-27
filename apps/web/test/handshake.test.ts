import { afterEach, describe, expect, test } from "bun:test";
import { EngineRuntime } from "../../../services/engine/src/runtime";
import { createEngineServer } from "../../../services/engine/src/server";
import { RealtimeClient } from "../src/lib/realtime/realtime-client";
import { useGameStore } from "../src/state/game-store";

type Open = {
  url: string;
  sent: string[];
  closes: string[];
  stop: () => Promise<void>;
};

const open: Open[] = [];

async function serve(): Promise<string> {
  const runtime = new EngineRuntime({ now: () => Date.now(), cluster: "localnet" });
  const { server } = createEngineServer(runtime, { port: 0 });
  const record = {
    url: `ws://127.0.0.1:${server.port}`,
    sent: [] as string[],
    closes: [] as string[],
    stop: async () => {
      await runtime.close();
      server.stop(true);
    },
  };
  open.push(record);
  return record.url;
}

function clientFor(url: string, record: Open): RealtimeClient {
  return new RealtimeClient({
    url,
    expectedCluster: "localnet",
    webSocketFactory: (target) => {
      const socket = new WebSocket(target);
      const send = socket.send.bind(socket);
      socket.send = (data: string) => {
        record.sent.push(data);
        send(data);
      };
      socket.addEventListener("close", (event: CloseEvent) => {
        record.closes.push(`${event.code}:${event.reason}`);
      });
      return socket;
    },
  });
}

async function settle(ms = 700): Promise<void> {
  await Bun.sleep(ms);
}

describe("realtime handshake against the engine", () => {
  afterEach(async () => {
    for (const record of open.splice(0)) await record.stop();
  });

  test("completes the handshake, receives a snapshot, and stays connected", async () => {
    const url = await serve();
    const record = open[0] as Open;
    useGameStore.setState({
      status: "idle",
      error: null,
      protocolState: { ...useGameStore.getState().protocolState, streamId: null, lastSeq: -1n },
    });
    const client = clientFor(url, record);
    client.start();
    await settle();

    const state = useGameStore.getState();
    expect(state.error).toBeNull();
    expect(state.status).toBe("live");
    expect(state.protocolState.streamId).not.toBeNull();
    expect(state.protocolState.lastSeq).toBeGreaterThanOrEqual(0n);

    const types = record.sent.map((raw) => (JSON.parse(raw) as { type: string }).type);
    expect(types[0]).toBe("hello");
    expect(types).toContain("resume");
    expect(record.closes).toEqual([]);
    client.stop();
  });

  test("does not resync when the engine heartbeats", async () => {
    const url = await serve();
    const record = open[0] as Open;
    useGameStore.setState({
      status: "idle",
      error: null,
      protocolState: { ...useGameStore.getState().protocolState, streamId: null, lastSeq: -1n },
    });
    const client = clientFor(url, record);
    client.start();
    await settle(1_200);
    expect(useGameStore.getState().status).toBe("live");
    expect(record.closes).toEqual([]);
    client.stop();
  });
});
