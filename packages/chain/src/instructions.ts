import type { TransactionSigner } from "@solana/kit";
import { type AccountMeta, AccountRole, getAddressEncoder, type Instruction } from "@solana/kit";
import {
  getIdlType,
  getInstruction,
  type IdlField,
  type IdlInstruction,
  type IdlType,
  PROGRAM_ADDRESS,
} from "./idl";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS } from "./pda";

export type AccountInput =
  | string
  | TransactionSigner
  | {
      address: string;
      signer?: TransactionSigner;
    };

export type AccountMap = Record<string, AccountInput | undefined>;
export type IdlValue = unknown;

function asBigInt(value: unknown): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error("numeric instruction value is not a safe integer");
    }
    return BigInt(value);
  }
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    return BigInt(value);
  }
  throw new Error("instruction value must be an unsigned integer");
}

function unsignedBytes(value: unknown, width: number): Uint8Array {
  const normalized = asBigInt(value);
  const limit = 1n << BigInt(width * 8);
  if (normalized < 0n || normalized >= limit) {
    throw new Error("unsigned instruction value is out of range");
  }
  const output = new Uint8Array(width);
  let remaining = normalized;
  for (let index = 0; index < width; index += 1) {
    output[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return output;
}

function signedBytes(value: unknown, width: number): Uint8Array {
  const normalized = asBigInt(value);
  const bits = BigInt(width * 8);
  const limit = 1n << (bits - 1n);
  if (normalized < -limit || normalized >= limit) {
    throw new Error("signed instruction value is out of range");
  }
  return unsignedBytes(BigInt.asUintN(width * 8, normalized), width);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function encodeDefined(name: string, value: unknown): Uint8Array {
  const type = getIdlType(name);
  if (type.type.kind !== "struct" || !type.type.fields) {
    throw new Error(`IDL type is not an encodable struct: ${name}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`defined instruction value must be an object: ${name}`);
  }
  const record = value as Record<string, unknown>;
  return concat(type.type.fields.map((field) => encodeIdlValue(record[field.name], field.type)));
}

function encodeIdlValue(value: unknown, type: IdlType): Uint8Array {
  if (typeof type === "string") {
    if (type === "u8") return unsignedBytes(value, 1);
    if (type === "u16") return unsignedBytes(value, 2);
    if (type === "u32") return unsignedBytes(value, 4);
    if (type === "u64") return unsignedBytes(value, 8);
    if (type === "u128") return unsignedBytes(value, 16);
    if (type === "i8") return signedBytes(value, 1);
    if (type === "i16") return signedBytes(value, 2);
    if (type === "i32") return signedBytes(value, 4);
    if (type === "i64") return signedBytes(value, 8);
    if (type === "i128") return signedBytes(value, 16);
    if (type === "bool") {
      if (typeof value !== "boolean") throw new Error("bool instruction value is invalid");
      return new Uint8Array([value ? 1 : 0]);
    }
    if (type === "pubkey") {
      if (typeof value !== "string") throw new Error("pubkey instruction value is invalid");
      return new Uint8Array(getAddressEncoder().encode(value as never));
    }
    if (type === "bytes" || type === "string") {
      if (type === "string") {
        if (typeof value !== "string") throw new Error("string instruction value is invalid");
        return new TextEncoder().encode(value);
      }
      if (!(value instanceof Uint8Array)) throw new Error("bytes instruction value is invalid");
      return new Uint8Array(value);
    }
    throw new Error(`unsupported IDL primitive: ${type}`);
  }
  if ("array" in type) {
    const [inner, length] = type.array;
    if (value instanceof Uint8Array && inner === "u8") {
      if (value.length !== length) throw new Error(`fixed array length mismatch for ${length}`);
      return new Uint8Array(value);
    }
    if (!Array.isArray(value) || value.length !== length) {
      throw new Error(`fixed array length mismatch for ${length}`);
    }
    return concat(value.map((item) => encodeIdlValue(item, inner)));
  }
  if ("defined" in type) {
    return encodeDefined(type.defined.name, value);
  }
  if ("option" in type) {
    if (value === null || value === undefined) return new Uint8Array([0]);
    return concat([new Uint8Array([1]), encodeIdlValue(value, type.option)]);
  }
  if ("coption" in type) {
    if (value === null || value === undefined) return new Uint8Array([0]);
    return concat([new Uint8Array([1]), encodeIdlValue(value, type.coption)]);
  }
  if ("vec" in type) {
    if (!Array.isArray(value) || !Number.isSafeInteger(value.length)) {
      throw new Error("vector instruction value is invalid");
    }
    return concat([
      unsignedBytes(value.length, 4),
      ...value.map((item) => encodeIdlValue(item, type.vec)),
    ]);
  }
  throw new Error("unsupported composite IDL type");
}

function roleFor(writable: boolean, signer: boolean): AccountRole {
  if (signer && writable) return AccountRole.WRITABLE_SIGNER;
  if (signer) return AccountRole.READONLY_SIGNER;
  if (writable) return AccountRole.WRITABLE;
  return AccountRole.READONLY;
}

function accountAddress(
  input: AccountInput | undefined,
  fixedAddress: string | undefined,
  name: string,
): string {
  if (input === undefined) {
    if (fixedAddress) return fixedAddress;
    throw new Error(`missing account input: ${name}`);
  }
  return typeof input === "string" ? input : input.address;
}

function accountObject(
  input: AccountInput | undefined,
): { address: string; signer?: TransactionSigner } | undefined {
  if (input === undefined || typeof input === "string") return undefined;
  const record = input as {
    address: string;
    signer?: TransactionSigner;
    signTransactions?: unknown;
  };
  const signer =
    record.signer ??
    (typeof record.signTransactions === "function" ? (input as TransactionSigner) : undefined);
  return { address: record.address, signer };
}

export function buildIdlInstruction(
  name: string,
  accountInputs: AccountMap,
  args: Record<string, IdlValue> = {},
): Instruction {
  const descriptor = getInstruction(name);
  const accounts: AccountMeta[] = [];
  for (const account of descriptor.accounts) {
    const input = accountInputs[account.name];
    const addressValue = accountAddress(input, account.address, account.name);
    const object = accountObject(input);
    const signer = account.signer === true;
    if (object?.signer && !signer) {
      throw new Error(`account ${account.name} is not a signer in the IDL`);
    }
    if (object?.signer && object.signer.address !== addressValue) {
      throw new Error(`signer address does not match account ${account.name}`);
    }
    const role = roleFor(account.writable === true, signer);
    if (object?.signer) {
      accounts.push({
        address: addressValue as never,
        role,
        signer: object.signer,
      } as unknown as AccountMeta);
    } else {
      accounts.push({ address: addressValue as never, role });
    }
  }
  for (const key of Object.keys(accountInputs)) {
    if (!descriptor.accounts.some((account) => account.name === key)) {
      throw new Error(`unknown account input for ${name}: ${key}`);
    }
  }
  for (const key of Object.keys(args)) {
    if (!descriptor.args.some((field) => field.name === key)) {
      throw new Error(`unknown instruction argument for ${name}: ${key}`);
    }
  }
  const encodedArgs = descriptor.args.map((field) => encodeIdlValue(args[field.name], field.type));
  const data = concat([new Uint8Array(descriptor.discriminator), ...encodedArgs]);
  return { programAddress: PROGRAM_ADDRESS, accounts, data };
}

const TOKEN_PROGRAM = TOKEN_PROGRAM_ADDRESS;
const ASSOCIATED_TOKEN_PROGRAM = ASSOCIATED_TOKEN_PROGRAM_ADDRESS;
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
/** Mirrors WITHDRAWAL_COOLDOWN_SECONDS in the program. */
const WITHDRAWAL_COOLDOWN_SECONDS = 86_400n;

export type CommitGameRoundInput = {
  payer: AccountInput;
  house: AccountInput;
  authority: AccountInput;
  vault: AccountInput;
  round: AccountInput;
  system_program?: AccountInput;
  roundId: bigint | number;
  seedCommitment: Uint8Array;
  merkleSiblings: readonly Uint8Array[];
  bettingDurationSeconds: bigint | number;
};

export function buildCommitGameRound(input: CommitGameRoundInput): Instruction {
  return buildIdlInstruction(
    "commit_game_round",
    {
      payer: input.payer,
      house: input.house,
      authority: input.authority,
      vault: input.vault,
      round: input.round,
      system_program: input.system_program ?? SYSTEM_PROGRAM,
    },
    {
      round_id: input.roundId,
      seed_commitment: input.seedCommitment,
      merkle_siblings: input.merkleSiblings,
      betting_duration_seconds: input.bettingDurationSeconds,
    },
  );
}

export type CloseBettingInput = { round: AccountInput; roundId: bigint | number };
export function buildCloseBetting(input: CloseBettingInput): Instruction {
  return buildIdlInstruction("close_betting", { round: input.round }, { round_id: input.roundId });
}

export type FinalizeRoundInput = {
  house: AccountInput;
  authority: AccountInput;
  round: AccountInput;
  roundId: bigint | number;
  seed: Uint8Array;
};
export function buildFinalizeRound(input: FinalizeRoundInput): Instruction {
  return buildIdlInstruction(
    "finalize_round",
    { house: input.house, authority: input.authority, round: input.round },
    { round_id: input.roundId, seed: input.seed },
  );
}

export type PlaceBetInput = {
  player: AccountInput;
  house: AccountInput;
  round: AccountInput;
  vault: AccountInput;
  hsol_mint: AccountInput;
  bet: AccountInput;
  system_program?: AccountInput;
  roundId: bigint | number;
  stakeLamports: bigint | number;
  autoCashoutBps: number;
};
export function buildPlaceBet(input: PlaceBetInput): Instruction {
  return buildIdlInstruction(
    "place_bet",
    {
      player: input.player,
      house: input.house,
      round: input.round,
      vault: input.vault,
      hsol_mint: input.hsol_mint,
      bet: input.bet,
      system_program: input.system_program ?? SYSTEM_PROGRAM,
    },
    {
      round_id: input.roundId,
      stake_lamports: input.stakeLamports,
      auto_cashout_bps: input.autoCashoutBps,
    },
  );
}

export type SettleCashoutInput = {
  house: AccountInput;
  round: AccountInput;
  bet: AccountInput;
  vault: AccountInput;
  hsol_mint: AccountInput;
  player: AccountInput;
  system_program?: AccountInput;
  roundId: bigint | number;
};
export function buildSettleCashout(input: SettleCashoutInput): Instruction {
  return buildIdlInstruction(
    "settle_cashout",
    {
      house: input.house,
      round: input.round,
      bet: input.bet,
      vault: input.vault,
      hsol_mint: input.hsol_mint,
      player: input.player,
      system_program: input.system_program ?? SYSTEM_PROGRAM,
    },
    { round_id: input.roundId },
  );
}

export type ExpireRoundInput = {
  house: AccountInput;
  round: AccountInput;
  roundId: bigint | number;
};
export function buildExpireRound(input: ExpireRoundInput): Instruction {
  return buildIdlInstruction(
    "expire_round",
    { house: input.house, round: input.round },
    { round_id: input.roundId },
  );
}

export type CompleteRoundInput = {
  house: AccountInput;
  round: AccountInput;
  roundId: bigint | number;
};
export function buildCompleteRound(input: CompleteRoundInput): Instruction {
  return buildIdlInstruction(
    "complete_round",
    { house: input.house, round: input.round },
    { round_id: input.roundId },
  );
}

export type RefundExpiredRoundInput = {
  house: AccountInput;
  round: AccountInput;
  bet: AccountInput;
  vault: AccountInput;
  hsol_mint: AccountInput;
  player: AccountInput;
  system_program?: AccountInput;
  roundId: bigint | number;
};
export function buildRefundExpiredRound(input: RefundExpiredRoundInput): Instruction {
  return buildIdlInstruction(
    "refund_expired_round",
    {
      house: input.house,
      round: input.round,
      bet: input.bet,
      vault: input.vault,
      hsol_mint: input.hsol_mint,
      player: input.player,
      system_program: input.system_program ?? SYSTEM_PROGRAM,
    },
    { round_id: input.roundId },
  );
}

export type InitializeSeedBatchInput = {
  house: AccountInput;
  authority: AccountInput;
  root: Uint8Array;
  startIndex: bigint | number;
  leafCount: bigint | number;
  depth: number;
};
export function buildInitializeSeedBatch(input: InitializeSeedBatchInput): Instruction {
  return buildIdlInstruction(
    "initialize_seed_batch",
    { house: input.house, authority: input.authority },
    {
      root: input.root,
      start_index: input.startIndex,
      leaf_count: input.leafCount,
      depth: input.depth,
    },
  );
}

export type InitializeHouseInput = {
  payer: AccountInput;
  authority: AccountInput;
  house: AccountInput;
  vault: AccountInput;
  hsol_mint: AccountInput;
  system_program?: AccountInput;
  token_program?: AccountInput;
  minRoundDurationSeconds: bigint | number;
  finalizationTimeoutSeconds: bigint | number;
};
export function buildInitializeHouse(input: InitializeHouseInput): Instruction {
  return buildIdlInstruction(
    "initialize_house",
    {
      payer: input.payer,
      authority: input.authority,
      house: input.house,
      vault: input.vault,
      hsol_mint: input.hsol_mint,
      system_program: input.system_program ?? SYSTEM_PROGRAM,
      token_program: input.token_program ?? TOKEN_PROGRAM,
    },
    {
      min_round_duration_seconds: input.minRoundDurationSeconds,
      finalization_timeout_seconds: input.finalizationTimeoutSeconds,
    },
  );
}

export type FundHouseInput = {
  authority: AccountInput;
  house: AccountInput;
  vault: AccountInput;
  hsol_mint: AccountInput;
  system_program?: AccountInput;
};
/**
 * Adds lamports to the vault without minting hSOL, which is the only way the
 * surplus that `place_bet` is measured against can be created on purpose. See
 * `handle_fund_house` in the program for why this is separate from deposit.
 */
export function buildFundHouse(input: FundHouseInput & { amount: bigint | number }): Instruction {
  return buildIdlInstruction(
    "fund_house",
    {
      house: input.house,
      authority: input.authority,
      vault: input.vault,
      hsol_mint: input.hsol_mint,
      system_program: input.system_program ?? SYSTEM_PROGRAM,
    },
    { amount: input.amount },
  );
}

export type SweepHouseInput = {
  authority: AccountInput;
  beneficiary: AccountInput;
  house: AccountInput;
  vault: AccountInput;
  hsol_mint: AccountInput;
  system_program?: AccountInput;
};
export function buildSweepHouse(input: SweepHouseInput): Instruction {
  return buildIdlInstruction(
    "sweep_house",
    {
      house: input.house,
      authority: input.authority,
      beneficiary: input.beneficiary,
      vault: input.vault,
      hsol_mint: input.hsol_mint,
      system_program: input.system_program ?? SYSTEM_PROGRAM,
    },
    {},
  );
}

export type DepositInput = {
  depositor: AccountInput;
  recipient: AccountInput;
  house: AccountInput;
  vault: AccountInput;
  hsol_mint: AccountInput;
  system_program?: AccountInput;
  token_program?: AccountInput;
  associated_token_program?: AccountInput;
  amount: bigint | number;
};
export function buildDeposit(input: DepositInput): Instruction {
  return buildIdlInstruction(
    "deposit",
    {
      depositor: input.depositor,
      recipient: input.recipient,
      house: input.house,
      vault: input.vault,
      hsol_mint: input.hsol_mint,
      system_program: input.system_program ?? SYSTEM_PROGRAM,
      token_program: input.token_program ?? TOKEN_PROGRAM,
      associated_token_program: input.associated_token_program ?? ASSOCIATED_TOKEN_PROGRAM,
    },
    { amount: input.amount },
  );
}

export type RequestWithdrawInput = {
  owner: AccountInput;
  house: AccountInput;
  vault: AccountInput;
  hsol_mint: AccountInput;
  owner_hsol: AccountInput;
  escrow: AccountInput;
  escrow_hsol: AccountInput;
  request: AccountInput;
  system_program?: AccountInput;
  token_program?: AccountInput;
  associated_token_program?: AccountInput;
  amount: bigint | number;
  /**
   * Cooldown in seconds before this request can be withdrawn. Defaults to the
   * protocol's 24 hours. A shorter value is only for testing; the program floors
   * it at MIN_WITHDRAWAL_COOLDOWN_SECONDS, so it can never be an instant drain.
   */
  cooldownSeconds?: bigint | number;
};
export function buildRequestWithdraw(input: RequestWithdrawInput): Instruction {
  return buildIdlInstruction(
    "request_withdraw",
    {
      owner: input.owner,
      house: input.house,
      vault: input.vault,
      hsol_mint: input.hsol_mint,
      owner_hsol: input.owner_hsol,
      escrow: input.escrow,
      escrow_hsol: input.escrow_hsol,
      request: input.request,
      system_program: input.system_program ?? SYSTEM_PROGRAM,
      token_program: input.token_program ?? TOKEN_PROGRAM,
      associated_token_program: input.associated_token_program ?? ASSOCIATED_TOKEN_PROGRAM,
    },
    {
      amount: input.amount,
      cooldown_seconds: input.cooldownSeconds ?? WITHDRAWAL_COOLDOWN_SECONDS,
    },
  );
}

export type CancelWithdrawInput = {
  house: AccountInput;
  request: AccountInput;
  owner: AccountInput;
  hsol_mint: AccountInput;
  escrow_hsol: AccountInput;
  owner_hsol: AccountInput;
  escrow: AccountInput;
  token_program?: AccountInput;
  system_program?: AccountInput;
};
export function buildCancelWithdraw(input: CancelWithdrawInput): Instruction {
  return buildIdlInstruction("cancel_withdraw", {
    house: input.house,
    request: input.request,
    owner: input.owner,
    hsol_mint: input.hsol_mint,
    escrow_hsol: input.escrow_hsol,
    owner_hsol: input.owner_hsol,
    escrow: input.escrow,
    token_program: input.token_program ?? TOKEN_PROGRAM,
    system_program: input.system_program ?? SYSTEM_PROGRAM,
  });
}

export type WithdrawInput = {
  house: AccountInput;
  request: AccountInput;
  owner: AccountInput;
  hsol_mint: AccountInput;
  vault: AccountInput;
  escrow: AccountInput;
  escrow_hsol: AccountInput;
  token_program?: AccountInput;
  system_program?: AccountInput;
};
export function buildWithdraw(input: WithdrawInput): Instruction {
  return buildIdlInstruction("withdraw", {
    house: input.house,
    request: input.request,
    owner: input.owner,
    hsol_mint: input.hsol_mint,
    vault: input.vault,
    escrow: input.escrow,
    escrow_hsol: input.escrow_hsol,
    token_program: input.token_program ?? TOKEN_PROGRAM,
    system_program: input.system_program ?? SYSTEM_PROGRAM,
  });
}

export function encodeInstructionData(name: string, args: Record<string, IdlValue>): Uint8Array {
  const descriptor: IdlInstruction = getInstruction(name);
  for (const key of Object.keys(args)) {
    if (!descriptor.args.some((field) => field.name === key)) {
      throw new Error(`unknown instruction argument for ${name}: ${key}`);
    }
  }
  return concat([
    new Uint8Array(descriptor.discriminator),
    ...descriptor.args.map((field: IdlField) => encodeIdlValue(args[field.name], field.type)),
  ]);
}
