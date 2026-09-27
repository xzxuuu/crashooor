import { describe, expect, test } from "bun:test";
import {
  cappedPriorityFee,
  JobStore,
  normalizeRpcSignature,
  normalizeYellowstoneUpdate,
  RpcEventSource,
  YELLOWSTONE_ADAPTER_BLOCKER,
} from "../src";

const program = "8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd";

describe("RPC chain events and fees", () => {
  test("caps the selected priority fee", () => {
    const samples = [
      { slot: 1n, prioritizationFee: 10n },
      { slot: 1n, prioritizationFee: 20n },
      { slot: 1n, prioritizationFee: 100n },
      { slot: 1n, prioritizationFee: 1_000n },
      { slot: 1n, prioritizationFee: 10_000n },
    ];
    expect(cappedPriorityFee(samples, 5_000n)).toBe(1_000n);
    expect(cappedPriorityFee(samples, 15n)).toBe(15n);
    expect(cappedPriorityFee([], 10n)).toBe(0n);
  });

  test("normalizes RPC and Yellowstone-shaped events", () => {
    const rpcEvent = normalizeRpcSignature({ signature: "sig", slot: 3n, err: null }, program);
    expect(rpcEvent.eventKey).toContain("3:sig:");
    expect(rpcEvent.failed).toBe(false);
    const yellowstone = normalizeYellowstoneUpdate(
      {
        transaction: {
          signature: "sig",
          slot: 4,
          transaction: {
            meta: {
              err: null,
              message: { accountKeys: [{ toString: () => program }], instructions: [{}] },
            },
          },
        },
      },
      program,
    );
    expect(yellowstone?.slot).toBe(4n);
    expect(yellowstone?.instructionCount).toBe(1);
  });

  test("deduplicates polling when no store is supplied", async () => {
    const seen: string[] = [];
    const source = new RpcEventSource(program, {
      getSignaturesForAddress: async () => [{ signature: "sig", slot: 1n, err: null }],
    } as never);
    await source.pollOnce((event) => {
      seen.push(event.eventKey);
    });
    await source.pollOnce((event) => {
      seen.push(event.eventKey);
    });
    expect(seen).toHaveLength(1);
  });

  test("records an inbox event only after successful handling", async () => {
    const store = new JobStore();
    const source = new RpcEventSource(
      program,
      {
        getSignaturesForAddress: async () => [{ signature: "sig", slot: 1n, err: null }],
      } as never,
      store,
    );
    let calls = 0;
    const handler = async () => {
      calls += 1;
      if (calls === 1) throw new Error("temporary handler failure");
    };
    try {
      await source.pollOnce(handler);
    } catch {}
    expect(store.hasInbox(`1:sig:${program}`)).toBe(false);
    await source.pollOnce(handler);
    expect(calls).toBe(2);
    expect(store.hasInbox(`1:sig:${program}`)).toBe(true);
    store.close();
  });

  test("exports the Yellowstone compatibility blocker", () => {
    expect(YELLOWSTONE_ADAPTER_BLOCKER).toContain("@solana/kit 8.3.0");
  });
});
