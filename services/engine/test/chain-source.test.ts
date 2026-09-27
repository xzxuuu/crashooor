import { describe, expect, test } from "bun:test";
import { deriveHouseBankroll } from "@crashooor/chain";
import { type ChainRpcPort, ChainStateReader } from "../src/chain-source";
import { EngineChainObserver } from "../src/observer";

const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111";

function encodeClock(unixSeconds: number): string {
  const data = new Uint8Array(44);
  new DataView(data.buffer).setBigInt64(36, BigInt(unixSeconds), true);
  return Buffer.from(data).toString("base64");
}

type StubOptions = {
  accounts?: Record<string, string>;
  programAccounts?: Array<{ pubkey: string; account: { data: [string, string] } }>;
  calls?: string[];
};

function stubRpc(options: StubOptions = {}): ChainRpcPort {
  return {
    getAccountInfo: (address, _config) => ({
      send: async () => {
        options.calls?.push(address);
        if (address === CLOCK_SYSVAR) {
          return { context: { slot: 1n }, value: { data: [encodeClock(1_000), "base64"] } };
        }
        const data = options.accounts?.[address];
        return {
          context: { slot: 1n },
          value: data === undefined ? null : { data: [data, "base64"] },
        };
      },
    }),
    getProgramAccounts: () => ({
      send: async () => ({ context: { slot: 1n }, value: options.programAccounts ?? [] }),
    }),
  };
}

describe("chain state reader", () => {
  test("returns an empty view when the house does not exist", async () => {
    const reader = new ChainStateReader(stubRpc());
    const view = await reader.read();
    expect(view.house).toBeNull();
    expect(view.round).toBeNull();
    expect(view.bets).toEqual([]);
  });

  test("reads the on chain clock instead of the local wall clock", async () => {
    const reader = new ChainStateReader(stubRpc());
    const view = await reader.read();
    expect(view.unixSeconds).toBe(1_000);
  });

  test("falls back to the local clock when the clock sysvar is unreadable", async () => {
    const before = Math.floor(Date.now() / 1000);
    const reader = new ChainStateReader({
      getAccountInfo: () => ({ send: async () => ({ context: { slot: 1n }, value: null }) }),
      getProgramAccounts: () => ({ send: async () => ({ context: { slot: 1n }, value: [] }) }),
    });
    const view = await reader.read();
    expect(view.unixSeconds).toBeGreaterThanOrEqual(before);
  });

  test("requests confirmed account reads", async () => {
    const calls: string[] = [];
    const commitments: Array<string | undefined> = [];
    const reader = new ChainStateReader({
      getAccountInfo: (address, config) => {
        calls.push(address);
        commitments.push(config.commitment);
        return { send: async () => ({ context: { slot: 1n }, value: null }) };
      },
      getProgramAccounts: () => ({ send: async () => ({ context: { slot: 1n }, value: [] }) }),
    });
    await reader.read();
    expect(calls).toContain(String((await deriveHouseBankroll())[0]));
    expect(commitments.filter((value) => value === "confirmed").length).toBeGreaterThan(0);
  });

  test("feeds the observer directly", async () => {
    const reader = new ChainStateReader(stubRpc());
    const enqueued: string[] = [];
    const observer = new EngineChainObserver({
      read: () => reader.read(),
      enqueue: (intent) => {
        enqueued.push(intent.action);
      },
    });
    expect(await observer.poll()).toEqual([]);
    expect(enqueued).toEqual([]);
  });
});
