import {
  type EventSequencer,
  type EventType,
  encodeWireEvent,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  type WireEnvelope,
  type WireEventData,
} from "@crashooor/protocol";

export type ClientTransport = {
  send(payload: string): void | Promise<void>;
  close(code?: number, reason?: string): void;
  bufferedAmount?: number;
};

function closeTransport(transport: ClientTransport, code?: number, reason?: string): void {
  try {
    transport.close(code, reason);
  } catch {}
}

export type QueueEntry = {
  event: WireEnvelope;
  bytes: number;
  priority: number;
};

export type QueueResult = "accepted" | "coalesced" | "dropped" | "overflow";

export class BoundedEventQueue {
  private readonly entries: QueueEntry[] = [];
  private closed = false;

  constructor(
    readonly maxMessages = 256,
    readonly maxBytes = 524_288,
  ) {
    if (
      !Number.isInteger(maxMessages) ||
      maxMessages < 1 ||
      !Number.isFinite(maxBytes) ||
      maxBytes < 1
    ) {
      throw new Error("queue limits are invalid");
    }
  }

  get size(): number {
    return this.entries.length;
  }

  get byteSize(): number {
    return this.entries.reduce((total, entry) => total + entry.bytes, 0);
  }

  get bufferedBytes(): number {
    return this.byteSize;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  enqueue(event: WireEnvelope, bytes: number): QueueResult {
    if (this.closed) return "overflow";
    if (!Number.isFinite(bytes) || bytes < 0) throw new Error("event byte size is invalid");
    const priority = event.type === "tick" ? 0 : event.type === "heartbeat" ? 1 : 2;
    while (this.entries.length + 1 > this.maxMessages || this.byteSize + bytes > this.maxBytes) {
      this.closed = true;
      return "overflow";
    }
    this.entries.push({ event, bytes, priority });
    return "accepted";
  }

  drain(): QueueEntry[] {
    return this.entries.splice(0, this.entries.length);
  }

  close(): void {
    this.closed = true;
    this.entries.length = 0;
  }
}

export type SnapshotProvider = () => WireEventData;

export class StreamBroadcaster {
  private readonly clients = new Map<
    string,
    { transport: ClientTransport; queue: BoundedEventQueue }
  >();
  private readonly flushChains = new Map<string, Promise<void>>();
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    readonly sequencer: EventSequencer,
    readonly snapshotProvider: SnapshotProvider,
    readonly maxMessages = 256,
    readonly maxBytes = 524_288,
    readonly maxBufferedBytes = 524_288,
    readonly onEvent?: (event: WireEnvelope) => void,
  ) {
    if (!Number.isFinite(maxBufferedBytes) || maxBufferedBytes < 1) {
      throw new Error("buffered byte limit is invalid");
    }
  }

  addClient(id: string, transport: ClientTransport): BoundedEventQueue {
    if (this.closed) throw new Error("broadcaster is closed");
    const previous = this.clients.get(id);
    if (previous) {
      previous.queue.close();
      closeTransport(previous.transport, 1012, "replaced");
    }
    const queue = new BoundedEventQueue(this.maxMessages, this.maxBytes);
    this.clients.set(id, { transport, queue });
    return queue;
  }

  clientBufferedBytes(id: string): number {
    const client = this.clients.get(id);
    if (!client) return 0;
    return client.queue.bufferedBytes + (client.transport.bufferedAmount ?? 0);
  }

  removeClient(id: string): void {
    const client = this.clients.get(id);
    client?.queue.close();
    this.clients.delete(id);
  }

  publish(event: WireEnvelope): void {
    if (event.scope !== "public") {
      try {
        this.onEvent?.(event);
      } catch {}
      return;
    }
    const payload = encodeWireEvent(event);
    const bytes = Buffer.byteLength(payload);
    for (const [id, client] of this.clients) {
      if (this.clientBufferedBytes(id) > this.maxBufferedBytes) {
        client.queue.close();
        closeTransport(client.transport, 1013, "resync_required");
        this.clients.delete(id);
        continue;
      }
      const result = client.queue.enqueue(event, bytes);
      if (result === "overflow") {
        client.queue.close();
        closeTransport(client.transport, 1013, "resync_required");
        this.clients.delete(id);
      } else {
        void this.flush(id);
      }
    }
    try {
      this.onEvent?.(event);
    } catch {}
  }

  next(type: EventType, roundId: string | null, data: WireEventData): WireEnvelope {
    const event = this.sequencer.next(type, roundId, data);
    this.publish(event);
    return event;
  }

  async snapshot(id: string, lastSeq?: string): Promise<WireEnvelope> {
    if (lastSeq !== undefined && !/^(0|[1-9][0-9]*)$/.test(lastSeq)) {
      throw new Error("invalid resume sequence");
    }
    const client = this.clients.get(id);
    if (!client) throw new Error("unknown client");
    if (this.clientBufferedBytes(id) > this.maxBufferedBytes) {
      client.queue.close();
      closeTransport(client.transport, 1013, "resync_required");
      this.clients.delete(id);
      throw new Error("client backpressure requires resync");
    }
    const data = { ...this.snapshotProvider() };
    if (lastSeq !== undefined) data.resumed_from_seq = lastSeq;
    const snapshot = this.sequencer.next("snapshot", null, data);
    const result = client.queue.enqueue(snapshot, Buffer.byteLength(encodeWireEvent(snapshot)));
    if (result === "overflow") {
      client.queue.close();
      closeTransport(client.transport, 1013, "resync_required");
      this.clients.delete(id);
      throw new Error("snapshot queue overflow");
    }
    try {
      this.onEvent?.(snapshot);
    } catch {}
    return snapshot;
  }

  async resume(id: string, lastSeq: string): Promise<WireEnvelope> {
    return this.snapshot(id, lastSeq);
  }

  async flush(id: string): Promise<void> {
    const previous = this.flushChains.get(id) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => this.flushNow(id));
    this.flushChains.set(id, current);
    try {
      await current;
    } finally {
      if (this.flushChains.get(id) === current) {
        this.flushChains.delete(id);
      }
    }
  }

  private async flushNow(id: string): Promise<void> {
    const client = this.clients.get(id);
    if (!client) return;
    try {
      for (const entry of client.queue.drain()) {
        await client.transport.send(encodeWireEvent(entry.event));
        if (this.clientBufferedBytes(id) > this.maxBufferedBytes) {
          client.queue.close();
          closeTransport(client.transport, 1013, "resync_required");
          this.clients.delete(id);
          return;
        }
      }
    } catch {
      client.queue.close();
      closeTransport(client.transport, 1011, "transport_error");
      this.clients.delete(id);
    }
  }

  startHeartbeat(roundId: string | null, data: WireEventData, periodMs = 1_000): void {
    if (!Number.isFinite(periodMs) || periodMs <= 0) throw new Error("heartbeat period is invalid");
    if (this.closed || this.heartbeatTimer) return;
    const send = () => {
      if (this.closed) return;
      this.next("heartbeat", roundId, data);
      this.heartbeatTimer = setTimeout(send, periodMs);
    };
    this.heartbeatTimer = setTimeout(send, periodMs);
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  close(): void {
    this.closed = true;
    this.stopHeartbeat();
    for (const [id, client] of this.clients) {
      client.queue.close();
      closeTransport(client.transport, 1001, "server_shutdown");
      this.clients.delete(id);
    }
    this.flushChains.clear();
  }
}

export function parseClientMessage(value: string): unknown {
  return JSON.parse(value) as { protocol?: string; v?: number; type?: string };
}

export function protocolHello(clientId: string, streamId?: string): Record<string, unknown> {
  return {
    protocol: PROTOCOL_NAME,
    v: PROTOCOL_VERSION,
    type: "hello",
    client_id: clientId,
    supported_versions: [PROTOCOL_VERSION],
    ...(streamId === undefined ? {} : { stream_id: streamId }),
  };
}
