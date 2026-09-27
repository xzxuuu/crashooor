import { describe, expect, test } from "bun:test";
import { createKitRpcAdapter, KitRpcAdapter } from "../src";

describe("Kit RPC adapter", () => {
  test("unwraps Solana JSON-RPC values", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { id: number; method: string };
        const value =
          body.method === "getLatestBlockhash"
            ? { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 123 }
            : body.method === "getBlockHeight"
              ? 456
              : body.method === "getSlot"
                ? 789
                : null;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { context: { slot: 1 }, value },
        });
      },
    });
    try {
      const rpc = createKitRpcAdapter(`http://127.0.0.1:${server.port}`);
      expect(await rpc.getLatestBlockhash()).toEqual({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 123n,
      });
      expect(await rpc.getBlockHeight()).toBe(456n);
      expect(await rpc.getSlot()).toBe(789n);
    } finally {
      server.stop(true);
    }
  });
});

describe("kit rpc adapter account reads", () => {
  test("requests the configured commitment for account reads", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const adapter = new KitRpcAdapter({
      getAccountInfo: (address: string, config: Record<string, unknown>) => ({
        send: async () => {
          requests.push({ address, ...config });
          return { context: { slot: 1n }, value: { executable: true } };
        },
      }),
    } as unknown as ConstructorParameters<typeof KitRpcAdapter>[0]);
    const confirmed = await adapter.getAccountInfo("11111111111111111111111111111111", "confirmed");
    expect(confirmed).toEqual({ executable: true });
    const finalized = await adapter.getAccountInfo("11111111111111111111111111111111");
    expect(finalized).toEqual({ executable: true });
    expect(requests[0]?.commitment).toBe("confirmed");
    expect(requests[1]?.commitment).toBe("confirmed");
    expect(requests[0]?.encoding).toBe("base64");
  });
});
