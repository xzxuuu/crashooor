import {
  HEARTBEAT_PERIOD_MS,
  PROGRAM_ID,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
} from "@crashooor/protocol/constants";
import { SequenceReducer } from "@crashooor/protocol/reducer";
import {
  type ClientMessage,
  validateServerEvent,
  type WireEnvelope,
} from "@crashooor/protocol/wire";
import { getDefaultCluster, getGameWebSocketUrl } from "@/lib/config";
import { isStale, reconnectDelay } from "@/lib/realtime/reconnect";
import { useGameStore } from "@/state/game-store";

export type RealtimeClientOptions = {
  store?: typeof useGameStore;
  url?: string | null;
  heartbeatPeriodMs?: number;
  expectedCluster?: string;
  webSocketFactory?: (url: string) => WebSocket;
};

function isHelloMessage(value: unknown): value is { type: "hello"; stream_id?: string } {
  return typeof value === "object" && value !== null && "type" in value && value.type === "hello";
}

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
    return crypto.randomUUID();
  return `web-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export class RealtimeClient {
  private readonly store: typeof useGameStore;
  private readonly url: string | null;
  private readonly heartbeatPeriodMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly expectedCluster: string;
  private readonly createSocket: (url: string) => WebSocket;
  private readonly clientId = randomId();
  private readonly reducer = new SequenceReducer();
  private readonly queue: WireEnvelope[] = [];
  private socket: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private reconnectAttempt = 0;
  private processing = false;
  private helloReceived = false;
  private serverStreamId: string | null = null;
  private initialSnapshotReceived = false;

  constructor(options: RealtimeClientOptions = {}) {
    this.store = options.store ?? useGameStore;
    this.url = options.url === undefined ? getGameWebSocketUrl() : options.url;
    this.heartbeatPeriodMs = options.heartbeatPeriodMs ?? HEARTBEAT_PERIOD_MS;
    this.heartbeatTimeoutMs = Math.max(2_500, this.heartbeatPeriodMs * 2.5);
    this.expectedCluster = options.expectedCluster ?? getDefaultCluster();
    this.createSocket = options.webSocketFactory ?? ((url) => new WebSocket(url));
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    if (!this.url) {
      this.store.getState().loadDemo();
      return;
    }
    this.connect();
    this.pingTimer = setInterval(
      () => this.ping(),
      Math.max(250, Math.floor(this.heartbeatPeriodMs / 2)),
    );
    this.healthTimer = setInterval(() => this.checkHealth(), 250);
    if (typeof window !== "undefined") {
      window.addEventListener("focus", this.onFocus);
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
  }

  stop(): void {
    this.stopped = true;
    this.clearReconnect();
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    if (this.healthTimer !== null) clearInterval(this.healthTimer);
    this.pingTimer = null;
    this.healthTimer = null;
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", this.onFocus);
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.queue.length = 0;
    this.socket?.close(1000, "client_stopped");
    this.socket = null;
  }

  reconnectNow(): void {
    if (this.stopped) return;
    this.clearReconnect();
    this.socket?.close(1000, "manual_resync");
    this.socket = null;
    this.connect();
  }

  private connect(): void {
    if (this.stopped || !this.url) return;
    this.store.getState().setStatus("connecting");
    this.helloReceived = false;
    this.initialSnapshotReceived = false;
    try {
      const socket = this.createSocket(this.url);
      this.socket = socket;
      socket.addEventListener("open", this.onOpen);
      socket.addEventListener("message", this.onMessage);
      socket.addEventListener("error", this.onError);
      socket.addEventListener("close", this.onClose);
    } catch (error) {
      this.store
        .getState()
        .setError(error instanceof Error ? error.message : "Unable to open realtime stream");
      this.scheduleReconnect();
    }
  }

  private readonly onOpen = (event: Event): void => {
    if (event.currentTarget !== this.socket) return;
    this.reconnectAttempt = 0;
    this.store.getState().setStatus("connecting");
    const hello: ClientMessage = {
      protocol: PROTOCOL_NAME,
      v: 1,
      type: "hello",
      client_id: this.clientId,
      supported_versions: [PROTOCOL_VERSION],
    };
    this.send(hello);
  };

  private readonly onMessage = (message: MessageEvent<string>): void => {
    if (message.currentTarget !== this.socket) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(message.data) as unknown;
    } catch {
      this.store.getState().setError("Realtime stream returned invalid JSON");
      return;
    }
    if (isHelloMessage(parsed)) {
      this.helloReceived = true;
      if (typeof parsed.stream_id === "string") this.serverStreamId = parsed.stream_id;
      this.sendResume();
      return;
    }
    if (!this.helloReceived) {
      this.store.getState().setError("Realtime stream did not complete the hello handshake");
      this.socket?.close(4003, "hello_required");
      return;
    }
    let event: WireEnvelope;
    try {
      event = validateServerEvent(parsed);
    } catch (error) {
      this.store
        .getState()
        .setError(error instanceof Error ? error.message : "Realtime event validation failed");
      return;
    }
    if (event.program_id !== PROGRAM_ID || event.cluster !== this.expectedCluster) {
      this.store
        .getState()
        .setError("Realtime stream identity does not match the configured cluster");
      this.socket?.close(4002, "identity_mismatch");
      return;
    }
    this.store.getState().setStatus("live");
    this.store.getState().setError(null);
    if (event.type === "snapshot" && !this.initialSnapshotReceived) {
      this.initialSnapshotReceived = true;
    }
    if (event.type === "resync_required") {
      this.store.getState().setStatus("resyncing");
      this.reconnectNow();
      return;
    }
    if (this.queue.length >= 256) {
      this.store.getState().setStatus("resyncing");
      this.queue.length = 0;
      this.reconnectNow();
      return;
    }
    this.queue.push(event);
    this.processQueue();
  };

  private processQueue(): void {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const event = this.queue.shift();
        if (!event) continue;
        const result = this.reducer.apply(event);
        if (!result.accepted) {
          if (result.needsResync) {
            this.store.getState().setStatus("resyncing");
            this.reconnectNow();
          }
          break;
        }
        this.store.getState().applyProtocolState(result.state, event);
        if (event.type === "error") {
          const message =
            typeof event.data.message === "string" ? event.data.message : "Realtime stream error";
          this.store.getState().setError(message);
        }
        if (event.type === "heartbeat") {
          const clientTime = event.data.client_time_ms;
          const receivedAt = Date.now();
          if (typeof clientTime === "number" && Number.isFinite(clientTime)) {
            const midpoint = (clientTime + receivedAt) / 2;
            this.store
              .getState()
              .setClockSample(event.server_time_ms - midpoint, event.server_time_ms);
          } else {
            this.store.getState().setClockSample(0, event.server_time_ms);
          }
        }
      }
    } catch (error) {
      this.store
        .getState()
        .setError(error instanceof Error ? error.message : "Realtime event processing failed");
      this.store.getState().setStatus("resyncing");
      this.reconnectNow();
    } finally {
      this.processing = false;
    }
  }

  private ping(): void {
    if (!this.isOpen()) return;
    const message: ClientMessage = {
      protocol: PROTOCOL_NAME,
      v: 1,
      type: "ping",
      nonce: randomId(),
      client_time_ms: Date.now(),
    };
    this.send(message);
  }

  private checkHealth(): void {
    if (!this.isOpen()) return;
    const lastMessage = this.store.getState().lastMessageAtMs;
    if (lastMessage > 0 && Date.now() - lastMessage > this.heartbeatTimeoutMs) {
      this.socket?.close(4001, "heartbeat_timeout");
      return;
    }
    if (isStale(lastMessage, Date.now(), this.heartbeatTimeoutMs)) {
      this.store.getState().setStatus("stale");
    }
  }

  private sendResume(): void {
    if (!this.isOpen() || !this.helloReceived) return;
    const state = this.store.getState().protocolState;
    const streamId = state.streamId ?? this.serverStreamId;
    if (streamId === null) return;
    const lastSeq = state.lastSeq < 0n ? 0n : state.lastSeq;
    const message: ClientMessage = {
      protocol: PROTOCOL_NAME,
      v: 1,
      type: "resume",
      stream_id: streamId,
      last_seq: lastSeq.toString(),
      last_round_id: state.round?.roundId ?? null,
      last_tick: state.round?.tick ?? 0,
    };
    this.send(message);
  }

  private readonly onFocus = (): void => {
    if (document.visibilityState !== "visible") return;
    this.sendResume();
    if (this.socket === null) this.connect();
  };

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === "visible") {
      this.sendResume();
      if (this.socket === null) this.connect();
    }
  };

  private readonly onError = (event: Event): void => {
    if (event.currentTarget !== this.socket) return;
    this.store.getState().setError("Realtime stream connection error");
  };

  private readonly onClose = (event: CloseEvent): void => {
    if (event.currentTarget !== this.socket) return;
    this.socket = null;
    if (this.stopped) return;
    this.store.getState().setStatus("offline");
    this.scheduleReconnect();
  };

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const delay = reconnectDelay(this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === 1;
  }

  private send(message: ClientMessage): void {
    if (!this.isOpen()) return;
    this.socket?.send(JSON.stringify(message));
  }
}

export function createRealtimeClient(options: RealtimeClientOptions = {}): RealtimeClient {
  return new RealtimeClient(options);
}
