import { afterEach, describe, expect, test } from "bun:test";
import { seedCommitment } from "@crashooor/protocol";
import { EngineRuntime } from "../../../services/engine/src/runtime";
import { createEngineServer } from "../../../services/engine/src/server";
import { RoundController } from "../../../services/engine/src/state";
import { RealtimeClient } from "../src/lib/realtime/realtime-client";
import { useGameStore } from "../src/state/game-store";

type Harness = {
  runtime: EngineRuntime;
  url: string;
  sent: string[];
  closes: string[];
  stop: () => Promise<void>;
};

let harness: Harness | null = null;

async function startEngine(heartbeatPeriodMs = 100_000): Promise<Harness> {
  const controller = new RoundController({
    requireMerkleProof: false,
    now: () => Date.now(),
    outcome: () => ({
      outcomeU: 1n,
      crashBps: 12_000n,
      instantCrash: false,
      crashTimeMillis: 100n,
    }),
  });
  const runtime = new EngineRuntime({
    controller,
    now: () => Date.now(),
    heartbeatPeriodMs,
  });
  const { server } = createEngineServer(runtime, { port: 0 });
  const record: Harness = {
    runtime,
    url: `ws://127.0.0.1:${server.port}`,
    sent: [],
    closes: [],
    stop: async () => {
      await runtime.close();
      server.stop(true);
    },
  };
  harness = record;
  runtime.start();
  return record;
}

function clientFor(record: Harness): RealtimeClient {
  return new RealtimeClient({
    url: record.url,
    expectedCluster: "localnet",
    heartbeatPeriodMs: 100_000,
    webSocketFactory: (url) => {
      const socket = new WebSocket(url);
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

function resetStore(): void {
  const current = useGameStore.getState().protocolState;
  useGameStore.setState({
    status: "idle",
    error: null,
    points: [{ elapsedMs: 0, multiplier: 1, source: "curve" }],
    history: [],
    protocolState: { ...current, streamId: null, lastSeq: -1n, round: null },
  });
}

async function untilLive(timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (useGameStore.getState().status === "live") return true;
    await Bun.sleep(20);
  }
  return false;
}

async function until(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await Bun.sleep(20);
  }
  return predicate();
}

describe("engine to browser round", () => {
  afterEach(async () => {
    await harness?.stop();
    harness = null;
  });

  test("streams a full round into the store", async () => {
    const record = await startEngine();
    resetStore();
    const client = clientFor(record);
    client.start();
    expect(await untilLive()).toBe(true);

    const seed = new Uint8Array(32).fill(7);
    record.runtime.commitRound({
      roundId: 1n,
      seedCommitment: seedCommitment(seed),
      merkleRoot: new Uint8Array(32).fill(8),
      merkleDepth: 24,
      merkleTreeSize: 16_777_216n,
      payoutCapLamports: 100_000_000n,
    });
    expect(
      await until(() => useGameStore.getState().protocolState.round?.phase === "betting"),
    ).toBe(true);

    record.runtime.startRound(seed, Date.now());
    expect(
      await until(() => {
        const phase = useGameStore.getState().protocolState.round?.phase;
        return phase === "running" || phase === "awaiting_finalization";
      }),
    ).toBe(true);
    expect(
      useGameStore
        .getState()
        .points.every((point) => point.multiplier > 0 && Number.isFinite(point.multiplier)),
    ).toBe(true);
    await Bun.sleep(200);
    record.runtime.requestFinalization(Date.now());
    expect(
      await until(() => {
        const phase = useGameStore.getState().protocolState.round?.phase;
        return phase === "awaiting_finalization";
      }, 2_000),
    ).toBe(true);

    record.runtime.confirmFinalizedFromChain({
      roundId: 1n,
      instruction: "finalize_round",
      status: "finalized",
      signature: "sig",
      observedAtMs: Date.now(),
    });
    expect(
      await until(() => {
        const state = useGameStore.getState();
        return state.protocolState.round?.crashBps !== null && state.history.length > 0;
      }),
    ).toBe(true);
    const state = useGameStore.getState();
    expect(state.protocolState.round?.crashBps).toBe(12_000n);
    expect(state.protocolState.round?.crashTimeMillis).toBe(100n);
    expect(state.history[0]).toMatchObject({ roundId: "1", status: "finalized" });
    expect(record.closes).toEqual([]);
    client.stop();
  });

  test("reconnects and keeps a single consistent history", async () => {
    const record = await startEngine();
    resetStore();
    const client = clientFor(record);
    client.start();
    expect(await untilLive()).toBe(true);

    const seed = new Uint8Array(32).fill(9);
    record.runtime.commitRound({
      roundId: 2n,
      seedCommitment: seedCommitment(seed),
      merkleRoot: new Uint8Array(32).fill(3),
      merkleDepth: 24,
      merkleTreeSize: 16_777_216n,
      payoutCapLamports: 100_000_000n,
    });
    expect(await until(() => useGameStore.getState().protocolState.round?.roundId === "2")).toBe(
      true,
    );

    client.reconnectNow();
    expect(await untilLive()).toBe(true);
    expect(await until(() => useGameStore.getState().protocolState.round?.roundId === "2")).toBe(
      true,
    );
    expect(useGameStore.getState().error).toBeNull();
    expect(useGameStore.getState().history.filter((entry) => entry.roundId === "2")).toHaveLength(
      0,
    );
    expect(useGameStore.getState().protocolState.lastSeq).toBeGreaterThanOrEqual(0n);
    client.stop();
  });
  test("a snapshot populates the round history on reload", async () => {
    // A page load starts with no history, and a round takes two minutes to finalize, so
    // the activity page used to read as broken on arrival rather than empty. The engine
    // ships the rounds it already watched conclude, so a client that connects after the
    // fact still gets the list.
    const record = await startEngine();
    resetStore();
    const client = clientFor(record);
    client.start();
    expect(await untilLive()).toBe(true);

    // One round driven all the way to a revealed outcome, using the same sequence as the
    // test above so the outcome itself is not the thing under test.
    const seed = new Uint8Array(32).fill(7);
    record.runtime.commitRound({
      roundId: 1n,
      seedCommitment: seedCommitment(seed),
      merkleRoot: new Uint8Array(32).fill(8),
      merkleDepth: 24,
      merkleTreeSize: 16_777_216n,
      payoutCapLamports: 100_000_000n,
    });
    expect(
      await until(() => useGameStore.getState().protocolState.round?.phase === "betting"),
    ).toBe(true);
    record.runtime.startRound(seed, Date.now());
    expect(
      await until(() => {
        const phase = useGameStore.getState().protocolState.round?.phase;
        return phase === "running" || phase === "awaiting_finalization";
      }),
    ).toBe(true);
    await Bun.sleep(200);
    record.runtime.requestFinalization(Date.now());
    expect(
      await until(
        () => useGameStore.getState().protocolState.round?.phase === "awaiting_finalization",
        2_000,
      ),
    ).toBe(true);
    record.runtime.confirmFinalizedFromChain({
      roundId: 1n,
      instruction: "finalize_round",
      status: "finalized",
      signature: "sig",
      observedAtMs: Date.now(),
    });
    expect(
      await until(() => {
        const state = useGameStore.getState();
        return state.protocolState.round?.crashBps !== null && state.history.length > 0;
      }),
    ).toBe(true);
    client.stop();

    // Now reload, as a browser would, with nothing carried over.
    resetStore();
    const reloaded = clientFor(record);
    reloaded.start();
    expect(await until(() => useGameStore.getState().history.length >= 1)).toBe(true);

    const entry = useGameStore.getState().history[0];
    expect(entry.roundId).toBe("1");
    // The crash point the engine derived for that seed, not a placeholder.
    expect(entry.multiplier).toBe("1.2x");
    expect(entry.status).toBe("finalized");
    // Seeded rows are rounds this client did not watch, so they claim nothing else.
    expect(entry.stake).toBe("\u2014");
    expect(entry.time).toBe("\u2014");
    reloaded.stop();
  });
});
