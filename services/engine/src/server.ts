import { PROTOCOL_VERSION, validateClientMessage, type WireEventData } from "@crashooor/protocol";
import type { ServerWebSocket } from "bun";
import { type ClientTransport, parseClientMessage, protocolHello } from "./broadcaster";
import { createEventBusFromEnv } from "./bus";
import { createObserverRuntimeFromEnv, type ObserverRuntime } from "./observer-runtime";
import { EngineRuntime } from "./runtime";

type SocketData = { id: string; streamId: string | null };

export type EngineServerOptions = {
  port?: number;
  hostname?: string;
  observerRuntime?: ObserverRuntime | null;
};

export type EngineServer = {
  server: ReturnType<typeof Bun.serve<SocketData>>;
  shutdown: () => Promise<void>;
};

export function createEngineServer(
  runtime: EngineRuntime,
  options: EngineServerOptions = {},
): EngineServer {
  const observerRuntime = options.observerRuntime ?? null;
  // Hand the observer's reads to the controller so the realtime stream carries the
  // chain's actual state. This is the link that was missing: the observer read the
  // chain and planned the right steps, but nothing told the broadcaster, so every
  // snapshot was a zero bankroll with a null slot, the app never saw a live stream,
  // and it disabled every signed control as read only.
  observerRuntime?.onPublisher?.((view) => {
    // Reconciled here rather than on a timer of its own. The observer has already
    // read the chain to produce this view, so a second loop would spend the request
    // budget getting the same facts again, and on a rate limited endpoint that was
    // the difference between the stream following the chain and being throttled into
    // failing every second. The controller is the one thing that was never told
    // about the chain's round, so this is the only place it can learn it.
    void observerRuntime?.reconciler?.reconcileFrom(view).catch((error: unknown) => {
      console.warn(
        `[engine] reconciling the chain round failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    const house = view.house;
    if (house === null) return;
    // Only fields the house account actually carries are mapped. It holds no
    // vault balance and no mint supply, so those two are left alone here: they are
    // read from the vault and the mint directly by the chain reader, and writing
    // them from a value that does not exist would be inventing one.
    runtime.controller.applyBankroll({
      lockedLamports: house.lockedSol,
      reservedPayoutLamports: house.reservedPayout,
      totalDepositedLamports: house.totalDeposited,
      totalStakeLamports: house.totalStake,
      totalPaidLamports: house.totalPayout,
      totalRefundedLamports: house.totalRefunded,
      housePnlLamports: house.housePnl,
      ...(view.vaultLamports === undefined ? {} : { vaultLamports: view.vaultLamports }),
      ...(view.hsolSupply === undefined ? {} : { hsolSupplyLamports: view.hsolSupply }),
      ...(view.slot === undefined ? {} : { observedSlotLamports: view.slot }),
      vaultObserved: view.vaultLamports !== undefined,
      supplyObserved: view.hsolSupply !== undefined,
    });
  });
  observerRuntime?.observer.start();
  const server = Bun.serve<SocketData>({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 8787,
    fetch(request, server) {
      if (server.upgrade(request, { data: { id: crypto.randomUUID(), streamId: null } })) return;
      const url = new URL(request.url);
      if (url.pathname === "/health") {
        return Response.json({
          ok: true,
          service: "engine",
          chainObserver: observerRuntime?.observer.isRunning ?? false,
          // A healthy observer with nothing to do and a healthy observer that
          // cannot act look identical from outside, so the difference is reported
          // rather than left to be discovered from a round that never opens.
          // A throttled endpoint stops rounds opening while every other signal still
          // reads healthy, so it is named rather than left to be inferred from a round
          // that never appears. The client goes read only on its own; this is why.
          throttle: observerRuntime?.observer.throttleState() ?? {
            throttled: false,
            message: null,
            consecutiveFailures: 0,
          },
          blocked:
            observerRuntime?.observer.blocked.map((entry) => ({
              step: entry.step,
              roundId: entry.roundId,
              reason: entry.reason,
              batch: entry.batch,
            })) ?? [],
          // What the last reconcile decided, in order. Reconciling reports the same
          // success whether it advanced the round or found nothing to do, so a round
          // that was never confirmed looked identical to one that needed no
          // confirmation, and the reveal never reaching the stream had no explanation.
          reconcile: (() => {
            const outcome = observerRuntime?.reconciler?.outcome;
            if (outcome === undefined || outcome === null) return null;
            return {
              // The round id is a bigint, which JSON.stringify refuses, so it is
              // carried as a string rather than failing the whole health response.
              steps: outcome.steps,
              roundId: outcome.roundId === null ? null : String(outcome.roundId),
            };
          })(),
          reconcileRecent: (observerRuntime?.reconciler?.history ?? []).map((entry) => ({
            steps: entry.steps,
            roundId: entry.roundId === null ? null : String(entry.roundId),
          })),
        });
      }
      if (url.pathname === "/snapshot") {
        const snapshot = runtime.snapshotData();
        return Response.json({ snapshot: snapshot.round, bankroll: snapshot.bankroll });
      }
      return new Response("Not found", { status: 404 });
    },
    websocket: {
      open(ws: ServerWebSocket<SocketData>) {
        const transport: ClientTransport = {
          send: (payload) => {
            ws.send(payload);
          },
          close: (code, reason) => ws.close(code, reason),
        };
        runtime.broadcaster.addClient(ws.data.id, transport);
      },
      async message(ws: ServerWebSocket<SocketData>, message) {
        try {
          const clientMessage = validateClientMessage(parseClientMessage(String(message)));
          if (clientMessage.type === "hello") {
            if (!clientMessage.supported_versions.includes(PROTOCOL_VERSION)) {
              throw new Error("unsupported protocol version");
            }
            ws.data.streamId = runtime.sequencer.streamId;
            ws.send(
              JSON.stringify(protocolHello(clientMessage.client_id, runtime.sequencer.streamId)),
            );
            // The hello is answered with the hello alone. A client states where it
            // left off by sending resume next, and the replay that answers it is the
            // snapshot. Pushing one here as well would shadow that replay, and a
            // client that resumed from a sequence number would be handed a snapshot
            // describing the present instead of the events it asked to catch up on.
          } else if (clientMessage.type === "ping") {
            const response: WireEventData = {
              nonce: clientMessage.nonce,
              client_time_ms: clientMessage.client_time_ms,
              server_time_ms: Date.now(),
            };
            runtime.heartbeat(response);
          } else if (clientMessage.type === "resume") {
            if (ws.data.streamId !== runtime.sequencer.streamId) {
              throw new Error("hello must precede resume");
            }
            if (clientMessage.stream_id !== runtime.sequencer.streamId) {
              throw new Error("resume stream does not match active stream");
            }
            await runtime.broadcaster.resume(ws.data.id, clientMessage.last_seq);
            await runtime.broadcaster.flush(ws.data.id);
          }
        } catch (error) {
          runtime.error({
            code: "INVALID_CLIENT_MESSAGE",
            message: error instanceof Error ? error.message : "invalid message",
            retryable: false,
          });
        }
      },
      close(ws: ServerWebSocket<SocketData>) {
        if (ws.data) runtime.broadcaster.removeClient(ws.data.id);
      },
    },
  });
  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    await observerRuntime?.stop();
    await runtime.close();
    server.stop(true);
  };
  return { server, shutdown };
}

if (import.meta.main) {
  const busResolution = await createEventBusFromEnv();
  const runtime = new EngineRuntime({ bus: busResolution.bus });
  runtime.start();
  const observerRuntime = await createObserverRuntimeFromEnv(Bun.env, runtime).catch(
    (error: unknown) => {
      console.warn(
        `engine: chain observer disabled (${error instanceof Error ? error.message : "unknown"})`,
      );
      return null;
    },
  );
  const started = createEngineServer(runtime, {
    port: Number(Bun.env.ENGINE_PORT ?? 8787),
    observerRuntime,
  });
  process.once("SIGINT", () => void started.shutdown());
  process.once("SIGTERM", () => void started.shutdown());
}
