export type BusListener = (payload: string) => void | Promise<void>;

export interface EventBus {
  publish(channel: string, payload: string): Promise<void>;
  subscribe(channel: string, listener: BusListener): Promise<() => void>;
  close(): Promise<void>;
}

export class InMemoryEventBus implements EventBus {
  private readonly channels = new Map<string, Set<BusListener>>();

  async publish(channel: string, payload: string): Promise<void> {
    const listeners = this.channels.get(channel) ?? [];
    for (const listener of listeners) {
      await listener(payload);
    }
  }

  async subscribe(channel: string, listener: BusListener): Promise<() => void> {
    const listeners = this.channels.get(channel) ?? new Set<BusListener>();
    listeners.add(listener);
    this.channels.set(channel, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.channels.delete(channel);
      }
    };
  }

  async close(): Promise<void> {
    this.channels.clear();
  }
}

export type RedisClientLike = {
  publish(channel: string, payload: string): Promise<unknown>;
  subscribe(channel: string, listener: (message: string) => void): Promise<unknown> | unknown;
  connect?(): Promise<void>;
  ping?(): Promise<unknown>;
  connected?: boolean;
  close?(): void | Promise<void>;
  quit?(): Promise<unknown>;
};

export type RedisClientFactory = (url: string) => RedisClientLike | Promise<RedisClientLike>;

export type EventBusResolution = {
  bus: EventBus;
  mode: "memory" | "redis";
  redisClient?: RedisClientLike;
};

export class RedisPubSubBus implements EventBus {
  private readonly fallback = new InMemoryEventBus();
  private readonly unsubscribers = new Set<() => void>();

  constructor(private readonly redis: RedisClientLike) {}

  async publish(channel: string, payload: string): Promise<void> {
    try {
      await this.redis.publish(channel, payload);
    } catch {
      await this.fallback.publish(channel, payload);
    }
  }

  async subscribe(channel: string, listener: BusListener): Promise<() => void> {
    let active = true;
    const fallbackUnsubscribe = await this.fallback.subscribe(channel, (payload) => {
      if (active) void listener(payload);
    });
    const wrapped = (message: string) => {
      if (active) {
        void listener(message);
      }
    };
    try {
      await this.redis.subscribe(channel, wrapped);
    } catch {}
    const unsubscribe = () => {
      active = false;
      fallbackUnsubscribe();
    };
    this.unsubscribers.add(unsubscribe);
    return unsubscribe;
  }

  async close(): Promise<void> {
    for (const unsubscribe of this.unsubscribers) {
      unsubscribe();
    }
    this.unsubscribers.clear();
    await this.fallback.close();
    if (this.redis.close) {
      await this.redis.close();
    } else {
      await this.redis.quit?.();
    }
  }
}

export function createEventBus(redis?: RedisClientBus): EventBus {
  return redis ? new RedisPubSubBus(redis) : new InMemoryEventBus();
}

function bunRedisFactory(url: string): RedisClientLike {
  return new Bun.RedisClient(url) as unknown as RedisClientLike;
}

async function verifyRedisClient(client: RedisClientLike): Promise<void> {
  if (client.connected !== true && !client.connect && !client.ping) {
    throw new Error("Redis client cannot be verified");
  }
  await client.connect?.();
  if (client.connected === false) throw new Error("Redis client is not connected");
  if (client.ping) {
    const response = await client.ping();
    if (response !== undefined && response !== "PONG")
      throw new Error("Redis ping verification failed");
  }
}

export async function createEventBusFromEnv(
  options: { redisUrl?: string; redisClientFactory?: RedisClientFactory } = {},
): Promise<EventBusResolution> {
  const url = options.redisUrl ?? Bun.env.REDIS_URL;
  if (!url) return { bus: new InMemoryEventBus(), mode: "memory" };
  try {
    const client = await (options.redisClientFactory ?? bunRedisFactory)(url);
    await verifyRedisClient(client);
    return { bus: new RedisPubSubBus(client), mode: "redis", redisClient: client };
  } catch {
    return { bus: new InMemoryEventBus(), mode: "memory" };
  }
}

export type RedisClientBus = RedisClientLike;
