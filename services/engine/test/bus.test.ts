import { describe, expect, test } from "bun:test";
import {
  createEventBus,
  createEventBusFromEnv,
  InMemoryEventBus,
  type RedisClientLike,
} from "../src";

describe("event bus", () => {
  test("publishes to subscribers and unsubscribes cleanly", async () => {
    const bus = new InMemoryEventBus();
    const values: string[] = [];
    const unsubscribe = await bus.subscribe("round", (value) => {
      values.push(value);
    });
    await bus.publish("round", "one");
    unsubscribe();
    await bus.publish("round", "two");
    expect(values).toEqual(["one"]);
    await bus.close();
  });

  test("verifies a Redis client and publishes on the requested channel", async () => {
    const published: Array<[string, string]> = [];
    const client: RedisClientLike = {
      connected: true,
      connect: async () => undefined,
      ping: async () => "PONG",
      publish: async (channel, payload) => {
        published.push([channel, payload]);
        return 1;
      },
      subscribe: async () => 1,
      close: async () => undefined,
    };
    const resolution = await createEventBusFromEnv({
      redisUrl: "redis://fake",
      redisClientFactory: () => client,
    });
    expect(resolution.mode).toBe("redis");
    await resolution.bus.publish("crashooor:engine:events", "payload");
    expect(published).toEqual([["crashooor:engine:events", "payload"]]);
    await resolution.bus.close();
  });

  test("falls back to memory when Redis verification or publication fails", async () => {
    const failedFactory = await createEventBusFromEnv({
      redisUrl: "redis://fake",
      redisClientFactory: () => {
        throw new Error("unavailable");
      },
    });
    expect(failedFactory.mode).toBe("memory");
    const values: string[] = [];
    await failedFactory.bus.subscribe("channel", (value) => {
      values.push(value);
    });
    await failedFactory.bus.publish("channel", "fallback");
    expect(values).toEqual(["fallback"]);
    const failedPublish = createEventBus({
      publish: async () => {
        throw new Error("offline");
      },
      subscribe: async () => 1,
    });
    const fallbackValues: string[] = [];
    await failedPublish.subscribe("channel", (value) => {
      fallbackValues.push(value);
    });
    await failedPublish.publish("channel", "fallback");
    expect(fallbackValues).toEqual(["fallback"]);
    await failedPublish.close();
  });
});
