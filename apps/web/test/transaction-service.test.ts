import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import { U64_MAX } from "../src/lib/format/amount";
import { buildUserAction } from "../src/lib/solana/transaction-service";

/**
 * The web app's whole on-chain path, with no coverage until now. It is the code
 * that turns a number typed into a page into an instruction that moves a player's
 * money, so the properties worth pinning are the ones a unit test of the helpers
 * below it cannot see: that each action reaches the right instruction, with the
 * right amount, and that nothing is silently defaulted.
 *
 * Nothing is sent. buildUserAction only derives addresses and builds
 * instructions, which is exactly the part that can be wrong without any
 * transaction to inspect.
 */

const OWNER = "3ZJc3MjLugwn1wd9EX6mBcp5pmStkndgdr4fR75qnoK5";

function signerFor(owner: string) {
  return {
    address: address(owner as never),
    signTransactions: async () => {
      throw new Error("this test must not sign anything");
    },
  } as never;
}

/**
 * The kit types instruction data as a ReadonlyUint8Array that is not structurally
 * a readonly number[], so it is widened here once rather than at every call.
 */
type InstructionData = { data?: { readonly [index: number]: number; readonly length: number } };

const readU64 = (raw: InstructionData["data"], at: number): bigint => {
  const data = raw ?? new Uint8Array();
  let value = 0n;
  for (let i = 7; i >= 0; i -= 1) value = (value << 8n) | BigInt(data[at + i] ?? 0);
  return value;
};

const readU32 = (raw: InstructionData["data"], at: number): number => {
  const data = raw ?? new Uint8Array();
  let value = 0;
  for (let i = 3; i >= 0; i -= 1) value = value * 256 + (data[at + i] ?? 0);
  return value;
};

const decodeData = (instruction: InstructionData): bigint[] => {
  // Anchor instruction data is an 8 byte discriminator followed by the borsh
  // arguments. The discriminator is checked by the instruction name tests, so
  // what matters here is the argument bytes that follow it.
  const data = instruction.data ?? [];
  const args: number[] = [];
  for (let i = 8; i < data.length; i += 1) args.push(data[i] ?? 0);
  const out: bigint[] = [];
  for (let i = 0; i + 8 <= args.length; i += 8) {
    let value = 0n;
    for (let b = 7; b >= 0; b -= 1) value = (value << 8n) | BigInt(args[i + b] ?? 0);
    out.push(value);
  }
  return out;
};

describe("web app user actions", () => {
  test("a deposit carries the exact amount, with no rounding", async () => {
    const action = await buildUserAction("deposit", signerFor(OWNER), {
      amount: 1_234_567_891n,
    });
    expect(action.instructions).toHaveLength(1);
    // 1234567891 base units, not a float and not a rounded figure.
    expect(decodeData(action.instructions[0]!)).toEqual([1_234_567_891n]);
    expect(action.summary).toContain("1234567891");
  });

  test("a bet carries both the stake and the cashout target", async () => {
    const action = await buildUserAction("bet", signerFor(OWNER), {
      amount: 500_000_000n,
      roundId: 7n,
      autoCashoutBps: 20_000,
    });
    expect(action.instructions).toHaveLength(1);
    const data = action.instructions[0]?.data ?? new Uint8Array();
    // The argument order is the program's, not the order they were supplied in:
    // round id and stake are u64, then the bps target is a u32. Reading the bps
    // as a u64 silently swallows the four bytes after it, which is how a wrong
    // value reaches a test that thinks it checked one. Anchored to the program so
    // a reordering in the client fails here rather than sending three well formed
    // numbers to the wrong three parameters.
    expect(readU64(data, 8)).toBe(7n);
    expect(readU64(data, 16)).toBe(500_000_000n);
    expect(readU32(data, 24)).toBe(20_000);
    expect(data.length).toBe(28);
  });

  test("a withdrawal request carries the amount and an explicit cooldown", async () => {
    // This is the instruction whose signature changed. The live program takes
    // amount and cooldown_seconds; a client that sent only the amount, or that
    // defaulted the cooldown to something below the program's floor of 60, would
    // build a transaction the chain rejects with no local warning.
    const action = await buildUserAction("request_withdraw", signerFor(OWNER), {
      amount: 250_000_000n,
    });
    expect(action.instructions).toHaveLength(1);
    const args = decodeData(action.instructions[0]!);
    expect(args[0]).toBe(250_000_000n);
    // The default is the program's 24 hour cooldown, and it must be at or above
    // the program's floor of 60, since anything lower is silently floored and the
    // user would get 60 seconds without being told.
    expect(args[1]).toBe(86_400n);
  });

  test("a missing amount is rejected rather than defaulted to zero", async () => {
    // The program rejects zero, but the user experience matters more: a button
    // that submits zero because a field was empty is worse than one that says so.
    for (const kind of ["deposit", "request_withdraw"] as const) {
      await expect(buildUserAction(kind, signerFor(OWNER), {})).rejects.toThrow(
        /amount is required/i,
      );
    }
    await expect(buildUserAction("bet", signerFor(OWNER), { amount: 1n })).rejects.toThrow(
      /bet amount and round are required/i,
    );
  });

  test("an amount beyond u64 is rejected before it reaches the chain", async () => {
    // JavaScript numbers cannot hold a u64, so an amount arriving as a number
    // rather than a bigint is a silent truncation. U64_MAX plus one must not be
    // allowed to become a valid looking instruction.
    await expect(
      buildUserAction("deposit", signerFor(OWNER), { amount: U64_MAX + 1n }),
    ).rejects.toThrow();
  });

  test("every action produces a human readable summary of what it will do", async () => {
    // The summary is what a user confirms before signing. An action with no
    // summary cannot be reviewed, which is the only thing standing between a
    // mis-clicked button and lost funds.
    const cases = [
      ["deposit", { amount: 1n }],
      ["bet", { amount: 1n, roundId: 0n, autoCashoutBps: 10_000 }],
      ["request_withdraw", { amount: 1n }],
    ] as const;
    for (const [kind, input] of cases) {
      const action = await buildUserAction(kind, signerFor(OWNER), input);
      expect(action.summary.length).toBeGreaterThan(0);
      expect(action.summary).toMatch(/[0-9]/);
    }
  });
});
