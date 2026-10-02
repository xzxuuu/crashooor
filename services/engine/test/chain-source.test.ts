import { describe, expect, test } from "bun:test";
import { accountDiscriminator, deriveHouseBankroll } from "@crashooor/chain";
import { getBase58Decoder } from "@solana/kit";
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

/**
 * Real borsh bytes for a HouseBankroll so the reader's decode path is exercised.
 * Written field by field from the IDL rather than padded, because a wrong offset
 * here would decode into plausible looking nonsense and defeat the test.
 */
/**
 * Real UserBet bytes, so the fallback's client side filter is exercised against the
 * same decode the engine uses rather than a stand in. The round id is written at the
 * same offset the memcmp filter uses, which is what makes the two paths agree.
 */
function encodeUserBetAccount(roundId: bigint): string {
  const data = new Uint8Array(79);
  data.set(accountDiscriminator("UserBet"), 0);
  const view = new DataView(data.buffer);
  let o = 8;
  view.setUint8(o, 1);
  o += 1; // version
  view.setUint8(o, 254);
  o += 1; // bump
  view.setBigUint64(o, roundId, true);
  o += 8;
  // The remaining fields are not what this test is about, and the decoder reads
  // them as fixed widths from whatever follows.
  o += 32; // player
  view.setBigUint64(o, 300_000n, true);
  o += 8; // stake
  view.setUint32(o, 20_000, true);
  o += 4; // auto cashout bps
  view.setBigUint64(o, 600_000n, true);
  o += 8; // max payout
  view.setUint8(o, 4);
  o += 1; // status Paid
  view.setBigInt64(o, 0n, true);
  o += 8; // settled at
  return Buffer.from(data).toString("base64");
}

function encodeHouseAccount(options: {
  hasActiveRound: boolean;
  activeRoundId: bigint;
  nextRoundId: bigint;
}): string {
  const data = new Uint8Array(304);
  const view = new DataView(data.buffer);
  // Account discriminator, or decodeKnownAccount rejects the bytes outright.
  data.set([20, 197, 211, 45, 214, 36, 134, 1], 0);
  let o = 8;
  const u64 = (value: bigint) => {
    view.setBigUint64(o, value, true);
    o += 8;
  };
  const u8 = (value: number) => {
    data[o] = value;
    o += 1;
  };
  u8(1); // version
  u8(254); // bump
  u8(253); // vault_bump
  u8(252); // mint_bump
  data.fill(1, o, o + 32); // authority
  o += 32;
  u64(3n); // min_round_duration_seconds
  u64(120n); // finalization_timeout_seconds
  u64(options.activeRoundId);
  u8(options.hasActiveRound ? 1 : 0);
  u64(options.nextRoundId);
  u8(0); // processing
  u8(1); // batch_initialized
  o += 32; // batch_root
  u64(0n); // batch_start_index
  u64(0n); // batch_next_index
  u64(2n); // batch_end_index
  u8(1); // batch_depth
  u64(2n); // batch_tree_size
  u64(2n); // batch_leaf_count
  u64(0n); // locked_sol
  u64(0n); // reserved_payout
  u64(0n); // total_deposited
  u64(0n); // total_withdrawn
  u64(0n); // total_stake
  u64(0n); // total_payout
  u64(0n); // total_refunded
  o += 16; // house_pnl, i128
  return Buffer.from(data).toString("base64");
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

  test("reports the vault balance with the slot it was actually read at", async () => {
    // The slot has to come from the balance read's own context. Fetching it
    // separately can land in a different slot and describe a moment the numbers
    // were never observed at, and the web app prints it beside every figure.
    const reader = new ChainStateReader({
      getAccountInfo: () => ({ send: async () => ({ context: { slot: 4_242n }, value: null }) }),
      getProgramAccounts: () => ({
        send: async () => ({ context: { slot: 4_242n }, value: [] }),
      }),
      getBalance: () => ({
        send: async () => ({ context: { slot: 4_242n }, value: 18_490_650_240n }),
      }),
    } as unknown as ChainRpcPort);
    const view = await reader.read();
    expect(view.vaultLamports).toBe(18_490_650_240n);
    expect(view.slot).toBe(4_242n);
  });

  test("reports no slot when the balance read carries no context", async () => {
    // Null rather than zero: a slot of zero is not a slot, and the UI shows it
    // beside the bankroll figures as though it were an observation.
    const reader = new ChainStateReader({
      getAccountInfo: () => ({ send: async () => ({ context: { slot: 1n }, value: null }) }),
      getProgramAccounts: () => ({ send: async () => ({ context: { slot: 1n }, value: [] }) }),
      getBalance: () => ({ send: async () => ({ value: 5n }) }),
    } as unknown as ChainRpcPort);
    const view = await reader.read();
    expect(view.vaultLamports).toBe(5n);
    expect(view.slot).toBeNull();
  });

  test("omits the vault balance entirely when the client cannot read one", async () => {
    // An absent balance is honest; a zero is not, and reporting zero for an
    // unread vault would read as an emptied house.
    const reader = new ChainStateReader(stubRpc());
    const view = await reader.read();
    expect(view.vaultLamports).toBeUndefined();
    expect(view.slot).toBeUndefined();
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

  test("filters bets by round id at the UserBet round_id offset", async () => {
    // The observer finds a round's bets with a memcmp at a hardcoded byte offset
    // into the UserBet account: 8 byte discriminator, then version and bump, then
    // round_id. If that prefix ever changes this silently matches the wrong
    // bets or none at all, so pin the filter against the real layout.
    const filters: unknown[] = [];
    const [houseAddress] = await deriveHouseBankroll();
    const reader = new ChainStateReader({
      getAccountInfo: (address) => {
        if (String(address) === String(houseAddress)) {
          return {
            send: async () => ({
              context: { slot: 1n },
              value: {
                data: [
                  encodeHouseAccount({ hasActiveRound: true, activeRoundId: 7n, nextRoundId: 8n }),
                  "base64",
                ],
              },
            }),
          };
        }
        return { send: async () => ({ context: { slot: 1n }, value: null }) };
      },
      getProgramAccounts: (_address, config) => {
        filters.push(...((config as { filters?: unknown[] }).filters ?? []));
        return { send: async () => ({ context: { slot: 1n }, value: [] }) };
      },
    });
    await reader.read();

    const roundFilter = filters.find(
      (filter) => (filter as { memcmp?: unknown }).memcmp !== undefined,
    ) as { memcmp: { offset: number; bytes: string } } | undefined;
    expect(roundFilter).toBeDefined();
    expect(roundFilter?.memcmp.offset).toBe(10);

    // The bytes must be round id 7 little endian at that offset, which is what
    // the chain will actually be asked to match.
    // The bytes field is base58, which is what the RPC specifies. It was base64,
    // which is not a decodable base58 string: strict endpoints rejected the filter
    // outright and the primary bet read never worked anywhere, hidden by the
    // unfiltered fallback.
    const expected = new Uint8Array(8);
    new DataView(expected.buffer).setBigUint64(0, 7n, true);
    expect(getBase58Decoder().decode(expected)).toBe((roundFilter?.memcmp.bytes ?? "") as string);
  });

  test("narrows to the bets when the endpoint rejects memcmp but accepts dataSize", async () => {
    // The public devnet endpoint rejects a memcmp filter and accepts a dataSize one.
    // Scanning the whole program would work too, but this read runs on every poll and
    // the account count grows without bound as rounds accumulate, so the narrower
    // filter is what keeps it affordable: eleven bets instead of every account.
    const [houseAddress] = await deriveHouseBankroll();
    const wanted = 13n;
    const seenFilters: unknown[][] = [];
    const reader = new ChainStateReader({
      getAccountInfo: (address: string) => {
        if (String(address) === String(houseAddress)) {
          return {
            send: async () => ({
              context: { slot: 5n },
              value: {
                data: [
                  encodeHouseAccount({
                    hasActiveRound: true,
                    activeRoundId: wanted,
                    nextRoundId: 14n,
                  }),
                  "base64",
                ],
              },
            }),
          };
        }
        return { send: async () => ({ context: { slot: 5n }, value: null }) };
      },
      getProgramAccounts: (_program: string, config: Record<string, unknown>) => ({
        send: async () => {
          const filters = (config.filters ?? []) as unknown[];
          seenFilters.push(filters);
          if (filters.length > 0 && (filters[0] as { memcmp?: unknown }).memcmp !== undefined) {
            throw new Error("INVALID_PARAMS_WITH_MESSAGE");
          }
          return {
            context: { slot: 5n },
            value: [
              { pubkey: "bet", account: { data: [encodeUserBetAccount(wanted), "base64"] } },
              { pubkey: "other", account: { data: [encodeUserBetAccount(11n), "base64"] } },
            ],
          };
        },
      }),
    } as unknown as ChainRpcPort);
    const view = await reader.read();
    expect(view.bets).toHaveLength(1);
    expect(view.bets[0]?.roundId).toBe(wanted);
    // The memcmp filter is tried first, then dataSize, and never the bare program.
    expect(seenFilters).toHaveLength(2);
    expect(((seenFilters[0] ?? [])[0] as { memcmp?: unknown } | undefined)?.memcmp).toBeDefined();
    expect(((seenFilters[1] ?? [])[0] as { dataSize?: number } | undefined)?.dataSize).toBe(79);
  });

  test("falls back to an unfiltered scan when the endpoint rejects memcmp", async () => {
    // Some endpoints reject every filter shape. Reporting that as no bets would be a
    // lie, and reporting nothing at all loses the refunds and settlements that depend
    // on these reads, so the whole program is scanned and the bets picked out here.
    const [houseAddress] = await deriveHouseBankroll();
    const wanted = 13n;
    const other = 11n;
    let sawFilter = false;
    const reader = new ChainStateReader({
      getAccountInfo: (address: string) => {
        if (String(address) === String(houseAddress)) {
          return {
            send: async () => ({
              context: { slot: 9n },
              value: {
                data: [
                  encodeHouseAccount({
                    hasActiveRound: true,
                    activeRoundId: wanted,
                    nextRoundId: 14n,
                  }),
                  "base64",
                ],
              },
            }),
          };
        }
        return { send: async () => ({ context: { slot: 9n }, value: null }) };
      },
      getProgramAccounts: (_program: string, config: Record<string, unknown>) => ({
        send: async () => {
          const filters = (config.filters ?? []) as unknown[];
          if (filters.length > 0) {
            sawFilter = true;
            throw new Error("INVALID_PARAMS_WITH_MESSAGE");
          }
          return {
            context: { slot: 9n },
            value: [
              { pubkey: "bet", account: { data: [encodeUserBetAccount(wanted), "base64"] } },
              { pubkey: "other", account: { data: [encodeUserBetAccount(other), "base64"] } },
              // A round account, which must be skipped rather than crashing the read.
              {
                pubkey: "round",
                account: {
                  data: [
                    encodeHouseAccount({
                      hasActiveRound: true,
                      activeRoundId: wanted,
                      nextRoundId: 14n,
                    }),
                    "base64",
                  ],
                },
              },
            ],
          };
        },
      }),
    } as unknown as ChainRpcPort);
    const view = await reader.read();
    expect(sawFilter).toBe(true);
    expect(view.bets).toHaveLength(1);
    expect(view.bets[0]?.roundId).toBe(wanted);
  });

  test("still reports the house and slot when the bet read is unsupported", async () => {
    // The public devnet endpoint answers getProgramAccounts with no filters and
    // rejects a memcmp one as INVALID_PARAMS. Because the bet read was awaited
    // directly it rejected read() and stopped the observer entirely, so the house,
    // the vault and the slot were all lost to a feature the endpoint does not have.
    const [houseAddress] = await deriveHouseBankroll();
    const reader = new ChainStateReader({
      getAccountInfo: (address: string) => {
        if (String(address) === String(houseAddress)) {
          return {
            send: async () => ({
              context: { slot: 77n },
              value: {
                data: [
                  encodeHouseAccount({ hasActiveRound: true, activeRoundId: 7n, nextRoundId: 8n }),
                  "base64",
                ],
              },
            }),
          };
        }
        return { send: async () => ({ context: { slot: 77n }, value: null }) };
      },
      getProgramAccounts: () => ({
        send: async () => {
          throw new Error("INVALID_PARAMS_WITH_MESSAGE");
        },
      }),
      getBalance: () => ({ send: async () => ({ context: { slot: 77n }, value: 500n }) }),
    } as unknown as ChainRpcPort);
    const view = await reader.read();
    expect(view.house).not.toBeNull();
    expect(view.vaultLamports).toBe(500n);
    expect(view.slot).toBe(77n);
    // No bets is honest here: an endpoint that cannot answer the question has not
    // told us there are none.
    expect(view.bets).toEqual([]);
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
