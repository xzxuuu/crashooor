import type { JobStore } from "./jobs";
import type { SolanaRpcPort } from "./rpc";

export type NormalizedChainEvent = {
  eventKey: string;
  slot: bigint;
  signature: string;
  commitment: "processed" | "confirmed" | "finalized";
  failed: boolean;
  accountKeys: string[];
  instructionCount: number;
  raw: unknown;
};

export type ChainEventHandler = (event: NormalizedChainEvent) => void | Promise<void>;

export interface ChainEventSource {
  start(handler: ChainEventHandler): Promise<void>;
  pollOnce(handler: ChainEventHandler): Promise<void>;
  stop(): Promise<void>;
}

export const YELLOWSTONE_ADAPTER_BLOCKER =
  "Yellowstone gRPC is not installed: @triton-one/yellowstone-grpc@7.0.1 currently targets @solana/* 7.x, while this workspace is pinned to @solana/kit 8.3.0. The tested RPC fallback remains active until a maintained 8.x-compatible adapter is verified.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asBytes(value: unknown): string {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (typeof value === "string") return value;
  if (isRecord(value)) {
    if (value.pubkey !== undefined) return asBytes(value.pubkey);
    if (typeof value.toString === "function") {
      const stringValue = value.toString();
      return stringValue === "[object Object]" ? "" : stringValue;
    }
  }
  return "";
}

export function normalizeRpcSignature(
  value: { signature: string; slot: bigint; err: unknown },
  programId: string,
  commitment: NormalizedChainEvent["commitment"] = "confirmed",
): NormalizedChainEvent {
  return {
    eventKey: `${value.slot}:${value.signature}:${programId}`,
    slot: value.slot,
    signature: value.signature,
    commitment,
    failed: value.err !== null,
    accountKeys: [],
    instructionCount: 0,
    raw: value,
  };
}

export function normalizeYellowstoneUpdate(
  value: unknown,
  programId: string,
): NormalizedChainEvent | null {
  if (!isRecord(value) || !isRecord(value.transaction)) return null;
  const transaction = value.transaction;
  const signature = transaction.signature;
  const slot = transaction.slot;
  if (typeof signature !== "string" || (typeof slot !== "bigint" && typeof slot !== "number"))
    return null;
  const meta =
    isRecord(transaction.transaction) && isRecord(transaction.transaction.meta)
      ? transaction.transaction.meta
      : undefined;
  const message = meta && isRecord(meta.message) ? meta.message : undefined;
  const accountKeys =
    message && Array.isArray(message.accountKeys)
      ? message.accountKeys.map(asBytes).filter(Boolean)
      : [];
  const normalizedSlot = typeof slot === "bigint" ? slot : BigInt(slot);
  const failed = Boolean(meta && "err" in meta && meta.err !== null);
  return {
    eventKey: `${normalizedSlot}:${signature}:${programId}`,
    slot: normalizedSlot,
    signature,
    commitment: "processed",
    failed,
    accountKeys,
    instructionCount:
      message && Array.isArray(message.instructions) ? message.instructions.length : 0,
    raw: value,
  };
}

export class RpcEventSource implements ChainEventSource {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private handler: ChainEventHandler | null = null;
  private readonly seenEventKeys = new Set<string>();

  constructor(
    private readonly programId: string,
    private readonly rpc: SolanaRpcPort,
    private readonly store?: JobStore,
    private readonly pollIntervalMs = 2_000,
  ) {}

  async start(handler: ChainEventHandler): Promise<void> {
    this.handler = handler;
    this.stopped = false;
    await this.pollOnce(handler);
    this.schedule();
  }

  async pollOnce(handler: ChainEventHandler = this.handler as ChainEventHandler): Promise<void> {
    if (!handler) throw new Error("chain event handler is not configured");
    const signatures = await this.rpc.getSignaturesForAddress(this.programId, 100);
    const ordered = [...signatures].sort((left, right) =>
      left.slot === right.slot
        ? left.signature.localeCompare(right.signature)
        : left.slot < right.slot
          ? -1
          : 1,
    );
    for (const signature of ordered) {
      const event = normalizeRpcSignature(signature, this.programId);
      if (this.store) {
        if (this.store.hasInbox(event.eventKey)) continue;
        await handler(event);
        this.store.recordInbox(event.eventKey, {
          signature: signature.signature,
          slot: signature.slot.toString(),
        });
        continue;
      }
      if (this.seenEventKeys.has(event.eventKey)) continue;
      await handler(event);
      this.seenEventKeys.add(event.eventKey);
      if (this.seenEventKeys.size > 10_000) {
        const oldest = this.seenEventKeys.values().next().value;
        if (oldest) this.seenEventKeys.delete(oldest);
      }
    }
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.pollOnce().finally(() => this.schedule());
    }, this.pollIntervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.handler = null;
  }
}

export class YellowstoneEventSource implements ChainEventSource {
  readonly blocker = YELLOWSTONE_ADAPTER_BLOCKER;

  async start(): Promise<void> {
    throw new Error(this.blocker);
  }

  async pollOnce(): Promise<void> {
    throw new Error(this.blocker);
  }

  async stop(): Promise<void> {}
}

export function createChainEventSource(
  programId: string,
  rpc: SolanaRpcPort,
  store?: JobStore,
  useYellowstone = false,
): ChainEventSource {
  return useYellowstone ? new YellowstoneEventSource() : new RpcEventSource(programId, rpc, store);
}
