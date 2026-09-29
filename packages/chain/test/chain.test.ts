import { describe, expect, test } from "bun:test";
import {
  BPS_DENOMINATOR,
  CHAIN_DOMAIN,
  INSTANT_CRASH_BPS,
  MAX_AUTO_CASHOUT_BPS,
  MAX_CRASH_BPS,
  MIN_AUTO_CASHOUT_BPS,
  OUTCOME_DOMAIN,
  PAYOUT_CAP_BPS,
  WITHDRAWAL_COOLDOWN_SECONDS,
} from "@crashooor/protocol";
import { type Address, getAddressEncoder } from "@solana/kit";
import {
  accountDiscriminator,
  buildCancelWithdraw,
  buildCloseBetting,
  buildCommitGameRound,
  buildCompleteRound,
  buildDeposit,
  buildExpireRound,
  buildFinalizeRound,
  buildFundHouse,
  buildIdlInstruction,
  buildInitializeHouse,
  buildInitializeSeedBatch,
  buildPlaceBet,
  buildRefundExpiredRound,
  buildRequestWithdraw,
  buildSettleCashout,
  buildSweepHouse,
  buildWithdraw,
  decodeAccount,
  deriveAllPdas,
  deriveAssociatedTokenAddress,
  deriveGameRound,
  ERROR_NAMES,
  errorCode,
  errorCodes,
  getInstruction,
  IDL,
  INSTRUCTION_NAMES,
  instructionDiscriminator,
  PDA_SEEDS,
  PROGRAM_ID,
  TOKEN_PROGRAM_ADDRESS,
} from "../src";

const player = "8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd" as Address;

function u64(value: bigint): Uint8Array {
  const output = new Uint8Array(8);
  let remaining = value;
  for (let index = 0; index < 8; index += 1) {
    output[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return output;
}

function u32(value: number): Uint8Array {
  const output = new Uint8Array(4);
  new DataView(output.buffer).setUint32(0, value, true);
  return output;
}

function i64(value: bigint): Uint8Array {
  const output = new Uint8Array(8);
  new DataView(output.buffer).setBigInt64(0, value, true);
  return output;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

describe("canonical chain package", () => {
  test("uses the checked-in IDL and canonical program ID", () => {
    expect(PROGRAM_ID).toBe("8nyKLB9PmdXE7GLQf87jVPEx6W8B9pxhymQUzTDWBNRd");
    expect(IDL.address).toBe(PROGRAM_ID);
    expect(IDL.instructions.map((instruction) => instruction.name)).toContain("close_betting");
    expect(IDL.instructions.map((instruction) => instruction.name)).toContain("complete_round");
  });

  test("derives distinct round and user-bet PDAs", async () => {
    const pdas = await deriveAllPdas(7n, player, player);
    expect(pdas.gameRound[0]).not.toBe(pdas.userBet[0]);
    expect(pdas.houseBankroll[0]).not.toBe(pdas.houseBankrollVault[0]);
    expect((await deriveGameRound(7n))[0]).toBe(pdas.gameRound[0]);
    expect((await deriveGameRound(8n))[0]).not.toBe(pdas.gameRound[0]);
  });

  test("derives associated token addresses from an independent reference", async () => {
    const owner = "7AxWF4HokBweSqMQshwBMP43of7j6GpXHuBDGT452B5f";
    const mint = "7nnJ3zh6bYy1kQzu61eMiGYpRC1dbnhnA6vHRWwEtHxf";
    const reference = await deriveAssociatedTokenAddress(owner, mint);
    expect(String(reference[0])).toBe("4YZwNU6MPK78aKH5wY2GHk1pbpJyiSui64f46DbVJgvX");
    expect(reference[1]).toBe(255);
    const explicit = await deriveAssociatedTokenAddress(owner, mint, TOKEN_PROGRAM_ADDRESS);
    expect(String(explicit[0])).toBe(String(reference[0]));
    const other = await deriveAssociatedTokenAddress(
      owner,
      "8iZHeB6WNubYFantsjCm3CB43hdM12oXdofZZHingr3B",
    );
    expect(String(other[0])).not.toBe(String(reference[0]));
    const otherOwner = await deriveAssociatedTokenAddress(player, mint);
    expect(String(otherOwner[0])).not.toBe(String(reference[0]));
  });

  test("builds instruction data from IDL discriminators", () => {
    const close = buildCloseBetting({ round: player, roundId: 9n });
    expect(String(close.programAddress)).toBe(IDL.address);
    expect(Array.from(close.data?.slice(0, 8) ?? [])).toEqual(
      Array.from(instructionDiscriminator("close_betting")),
    );
    expect(Array.from(close.data?.slice(8) ?? [])).toEqual(Array.from(u64(9n)));
    expect(String(close.accounts?.[0].address)).toBe(player);
    expect(close.accounts?.[0].role).toBe(1);
  });

  test("encodes commit arguments including a 24-level proof", () => {
    const siblings = Array.from({ length: 24 }, () => new Uint8Array(32).fill(2));
    const commitment = new Uint8Array(32).fill(3);
    const instruction = buildCommitGameRound({
      payer: player,
      house: player,
      authority: player,
      vault: player,
      round: player,
      roundId: 4n,
      seedCommitment: commitment,
      merkleSiblings: siblings,
      bettingDurationSeconds: 30n,
    });
    expect(Array.from(instruction.data?.slice(0, 8) ?? [])).toEqual(
      Array.from(instructionDiscriminator("commit_game_round")),
    );
    expect(instruction.data?.length).toBe(8 + 8 + 32 + 24 * 32 + 8);
    expect(instruction.accounts?.map((account) => account.role)).toEqual([3, 1, 2, 1, 1, 0]);
  });

  test("decodes a Borsh GameRound account in Anchor field order", () => {
    const data = concat(
      accountDiscriminator("GameRound"),
      new Uint8Array([1, 2]),
      u64(12n),
      new Uint8Array([2]),
      new Uint8Array(getAddressEncoder().encode(player)),
      new Uint8Array(32).fill(3),
      new Uint8Array(32).fill(4),
      u64(13n),
      new Uint8Array([24]),
      u64(16_777_216n),
      ...Array.from({ length: 24 }, () => new Uint8Array(32).fill(5)),
      u32(13),
      i64(1n),
      i64(2n),
      i64(3n),
      i64(4n),
      u64(5n),
      u64(6n),
      u64(7n),
      u64(8n),
      u64(9n),
      new Uint8Array(16),
      u64(10n),
      u64(11n),
      u64(12n),
      new Uint8Array(32).fill(6),
      u64(123n),
      u32(12_345),
      new Uint8Array([0]),
      u64(1_000n),
      i64(5n),
    );
    const decoded = decodeAccount("GameRound", data);
    expect(decoded).toMatchObject({
      version: 1,
      bump: 2,
      roundId: 12n,
      state: "Finalized",
      merkleLeafIndex: 13n,
      merkleDepth: 24,
      merkleTreeSize: 16_777_216n,
      crashBps: 12_345,
    });
  });

  test("decodes a Borsh UserBet account using the IDL discriminator", () => {
    const data = concat(
      accountDiscriminator("UserBet"),
      new Uint8Array([1, 2]),
      u64(12n),
      new Uint8Array(getAddressEncoder().encode(player)),
      u64(1000n),
      u32(15_000),
      u64(1500n),
      new Uint8Array([0]),
      new Uint8Array(8),
    );
    const decoded = decodeAccount("UserBet", data);
    expect(decoded).toMatchObject({
      version: 1,
      bump: 2,
      roundId: 12n,
      stakeLamports: 1_000n,
      autoCashoutBps: 15_000,
      status: "Pending",
    });
  });

  test("decodes a Borsh WithdrawalRequest account in Anchor field order", () => {
    const data = concat(
      accountDiscriminator("WithdrawalRequest"),
      new Uint8Array([1, 2]),
      new Uint8Array(getAddressEncoder().encode(player)),
      u64(1_000n),
      i64(1_700_000_000n),
      i64(1_700_086_400n),
      new Uint8Array([0]),
    );
    const decoded = decodeAccount("WithdrawalRequest", data);
    expect(decoded).toMatchObject({
      version: 1,
      bump: 2,
      owner: player,
      amount: 1_000n,
      requestedAt: 1_700_000_000n,
      unlockAt: 1_700_086_400n,
      state: "Requested",
    });
  });

  test("every exported builder names an instruction the IDL actually has", async () => {
    // A builder for an instruction the IDL dropped would compile fine and only
    // throw when called, which is how a removed instruction can linger as dead
    // code. buildSetWithdrawalCooldown did exactly that.
    const exported = Object.entries(await import("../src")).filter(
      ([, value]) => typeof value === "function" && /^build[A-Z]/.test(value.name ?? ""),
    );
    expect(exported.length).toBeGreaterThan(10);
    for (const [name] of exported) {
      if (name === "buildIdlInstruction") continue;
      const instruction = name
        .replace(/^build/, "")
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase();
      expect(INSTRUCTION_NAMES).toContain(instruction);
    }
  });

  test("client constants agree with the ones the program publishes", () => {
    // The clients enforce these limits before submitting, so a drift between
    // the TS constants and the program would let a form accept a value the
    // chain rejects, or hide a value the chain would accept. The IDL publishes
    // the program constants, so pin them against that rather than by hand.
    const programConstants = new Map(IDL.constants.map((entry) => [entry.name, entry.value]));
    // The typed IDL surface stringifies constant values, so accept either the
    // raw number/array or its string form rather than assuming one shape.
    const raw = (name: string): unknown => {
      const value = programConstants.get(name);
      if (value === undefined) throw new Error(`the IDL does not publish ${name}`);
      return value;
    };
    const numeric = (name: string): bigint => {
      const value = raw(name);
      if (typeof value === "number") return BigInt(value);
      if (typeof value === "string" && /^[0-9]+$/.test(value)) return BigInt(value);
      throw new Error(`${name} is not a numeric constant: ${JSON.stringify(value)}`);
    };
    const bytes = (name: string): string => {
      const value = raw(name);
      if (Array.isArray(value)) {
        return new TextDecoder().decode(new Uint8Array(value as number[]));
      }
      if (typeof value === "string" && /^\[[0-9, ]*\]$/.test(value)) {
        return new TextDecoder().decode(new Uint8Array(JSON.parse(value) as number[]));
      }
      throw new Error(`${name} is not a byte constant: ${JSON.stringify(value)}`);
    };

    expect(BPS_DENOMINATOR).toBe(numeric("BPS_DENOMINATOR"));
    expect(INSTANT_CRASH_BPS).toBe(numeric("INSTANT_CRASH_BPS"));
    expect(MAX_CRASH_BPS).toBe(numeric("MAX_CRASH_BPS"));
    expect(MIN_AUTO_CASHOUT_BPS).toBe(numeric("MIN_AUTO_CASH_OUT_BPS"));
    expect(MAX_AUTO_CASHOUT_BPS).toBe(numeric("MAX_AUTO_CASH_OUT_BPS"));
    expect(PAYOUT_CAP_BPS).toBe(numeric("PAYOUT_CAP_BPS"));
    expect(BigInt(WITHDRAWAL_COOLDOWN_SECONDS)).toBe(numeric("WITHDRAWAL_COOLDOWN_SECONDS"));
    expect(new TextDecoder().decode(CHAIN_DOMAIN)).toBe(bytes("CHAIN_DOMAIN"));
    expect(new TextDecoder().decode(OUTCOME_DOMAIN)).toBe(bytes("OUTCOME_DOMAIN"));

    // The PDA seeds the clients derive from must be the program's. A changed
    // seed would silently produce a different set of addresses rather than
    // fail, so compare the table the derivations actually use.
    const seedTable: Array<[keyof typeof PDA_SEEDS, string]> = [
      ["houseBankroll", "HOUSE_BANKROLL_SEED"],
      ["houseBankrollVault", "HOUSE_BANKROLL_VAULT_SEED"],
      ["hsolMint", "HSOL_MINT_SEED"],
      ["gameRound", "GAME_ROUND_SEED"],
      ["userBet", "USER_BET_SEED"],
      ["withdrawalEscrow", "WITHDRAWAL_ESCROW_SEED"],
      ["withdrawalRequest", "WITHDRAWAL_REQUEST_SEED"],
    ];
    for (const [key, constant] of seedTable) {
      expect(String(PDA_SEEDS[key])).toBe(bytes(constant));
    }
  });

  test("rejects unknown instruction and account inputs", () => {
    expect(() =>
      buildIdlInstruction("close_betting", { round: player, unknown: player } as never, {
        round_id: 1n,
      }),
    ).toThrow();
  });

  test("exposes every program error code from the IDL", () => {
    expect(errorCode("ZeroAmount")).toBe(6000);
    expect(errorCode("NoHouseSurplus")).toBe(6046);
    expect(errorCodes(["BettingStillOpen", "FinalizationTooEarly"])).toEqual(new Set([6015, 6016]));
    expect(() => errorCode("NotAnError")).toThrow();
    expect(ERROR_NAMES).toContain("ActiveRoundExists");
  });

  test("every builder supplies the full IDL account list for its instruction", () => {
    const address = "11111111111111111111111111111112" as Address;
    const bytes = new Uint8Array(32).fill(1);
    const signer = { address, publicKey: null, signTransaction: async () => ({}) };
    const signers = { address, signer } as never;
    const built: Array<[string, { accounts?: readonly unknown[] }]> = [
      [
        "initialize_house",
        buildInitializeHouse({
          payer: signers,
          authority: signers,
          house: address,
          vault: address,
          hsol_mint: address,
          minRoundDurationSeconds: 1n,
          finalizationTimeoutSeconds: 5n,
        }),
      ],
      [
        "deposit",
        buildDeposit({
          depositor: signers,
          recipient: address,
          house: address,
          vault: address,
          hsol_mint: address,
          amount: 1n,
        }),
      ],
      [
        "fund_house",
        buildFundHouse({
          authority: signers,
          house: address,
          vault: address,
          hsol_mint: address,
          amount: 1n,
        }),
      ],
      [
        "sweep_house",
        buildSweepHouse({
          authority: signers,
          beneficiary: signers,
          house: address,
          vault: address,
          hsol_mint: address,
        }),
      ],
      [
        "initialize_seed_batch",
        buildInitializeSeedBatch({
          house: address,
          authority: signers,
          root: bytes,
          startIndex: 0n,
          leafCount: 1n,
          depth: 0,
        }),
      ],
      [
        "commit_game_round",
        buildCommitGameRound({
          payer: signers,
          authority: signers,
          house: address,
          vault: address,
          round: address,
          roundId: 0n,
          seedCommitment: bytes,
          merkleSiblings: Array.from({ length: 24 }, () => bytes),
          bettingDurationSeconds: 1n,
        }),
      ],
      ["close_betting", buildCloseBetting({ round: address, roundId: 0n })],
      [
        "finalize_round",
        buildFinalizeRound({
          house: address,
          authority: signers,
          round: address,
          roundId: 0n,
          seed: bytes,
        }),
      ],
      [
        "place_bet",
        buildPlaceBet({
          player: signers,
          house: address,
          round: address,
          vault: address,
          hsol_mint: address,
          bet: address,
          roundId: 0n,
          stakeLamports: 1n,
          autoCashoutBps: 10_000,
        }),
      ],
      [
        "settle_cashout",
        buildSettleCashout({
          house: address,
          round: address,
          bet: address,
          vault: address,
          hsol_mint: address,
          player: address,
          roundId: 0n,
        }),
      ],
      ["expire_round", buildExpireRound({ house: address, round: address, roundId: 0n })],
      ["complete_round", buildCompleteRound({ house: address, round: address, roundId: 0n })],
      [
        "refund_expired_round",
        buildRefundExpiredRound({
          house: address,
          round: address,
          bet: address,
          vault: address,
          hsol_mint: address,
          player: address,
          roundId: 0n,
        }),
      ],
      [
        "request_withdraw",
        buildRequestWithdraw({
          owner: signers,
          house: address,
          vault: address,
          hsol_mint: address,
          owner_hsol: address,
          escrow: address,
          escrow_hsol: address,
          request: address,
          amount: 1n,
        }),
      ],
      [
        "cancel_withdraw",
        buildCancelWithdraw({
          house: address,
          request: address,
          owner: signers,
          hsol_mint: address,
          escrow_hsol: address,
          owner_hsol: address,
          escrow: address,
        }),
      ],
      [
        "withdraw",
        buildWithdraw({
          house: address,
          request: address,
          owner: signers,
          hsol_mint: address,
          vault: address,
          escrow: address,
          escrow_hsol: address,
        }),
      ],
    ];
    expect(built.map(([name]) => name).sort()).toEqual(INSTRUCTION_NAMES.slice().sort());
    for (const [name, instruction] of built) {
      const expected = getInstruction(name);
      expect(`${name}:${instruction.accounts?.length ?? 0}`).toBe(
        `${name}:${expected.accounts.length}`,
      );
    }
  });

  test("requires the sweep and expiry instructions in the canonical IDL", () => {
    for (const name of [
      "sweep_house",
      "expire_round",
      "refund_expired_round",
      "complete_round",
    ] as const) {
      expect(INSTRUCTION_NAMES).toContain(name);
    }
    expect(instructionDiscriminator("sweep_house")).toHaveLength(8);
  });
});
