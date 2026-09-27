import { PROGRAM_ID } from "@crashooor/protocol/constants";
import { type Address, address, getAddressEncoder } from "@solana/kit";
import rawIdl from "../idl/crash_bankroll.json";

export type IdlType =
  | string
  | { array: [IdlType, number] }
  | { defined: { name: string } }
  | { option: IdlType }
  | { coption: IdlType }
  | { vec: IdlType };

export type IdlField = { name: string; type: IdlType };
export type IdlInstruction = {
  name: string;
  discriminator: number[];
  accounts: Array<{
    name: string;
    writable?: boolean;
    signer?: boolean;
    address?: string;
  }>;
  args: IdlField[];
};

export type CrashIdl = {
  address: string;
  metadata: { name: string; version: string; spec: string };
  instructions: IdlInstruction[];
  accounts: Array<{ name: string; discriminator: number[] }>;
  events: Array<{ name: string; discriminator: number[] }>;
  types: Array<{
    name: string;
    type: { kind: string; fields?: IdlField[]; variants?: Array<{ name: string }> };
  }>;
  constants: Array<{ name: string; type: string; value: unknown }>;
  errors: Array<{ code: number; name: string; msg: string }>;
};

export const IDL = rawIdl as unknown as CrashIdl;
export const PROGRAM_ADDRESS: Address = address(PROGRAM_ID);

export const INSTRUCTION_NAMES = IDL.instructions.map((instruction) => instruction.name);
export const ACCOUNT_NAMES = IDL.accounts.map((account) => account.name);
export const ERROR_NAMES = IDL.errors.map((error) => error.name);

const REQUIRED_INSTRUCTIONS = [
  "initialize_house",
  "initialize_seed_batch",
  "commit_game_round",
  "close_betting",
  "place_bet",
  "finalize_round",
  "settle_cashout",
  "expire_round",
  "refund_expired_round",
  "complete_round",
  "deposit",
  "sweep_house",
  "request_withdraw",
  "cancel_withdraw",
  "withdraw",
] as const;
const REQUIRED_ACCOUNTS = ["GameRound", "HouseBankroll", "UserBet", "WithdrawalRequest"] as const;

export function assertCanonicalIdl(): void {
  if (IDL.address !== PROGRAM_ID) {
    throw new Error("IDL program address does not match the canonical program ID");
  }
  if (IDL.metadata.name !== "crash_bankroll") {
    throw new Error("unexpected IDL program name");
  }
  for (const name of REQUIRED_INSTRUCTIONS) {
    if (!INSTRUCTION_NAMES.includes(name)) {
      throw new Error(`canonical instruction is missing: ${name}`);
    }
  }
  for (const name of REQUIRED_ACCOUNTS) {
    if (!ACCOUNT_NAMES.includes(name)) {
      throw new Error(`canonical account is missing: ${name}`);
    }
  }
}

export function getInstruction(name: string): IdlInstruction {
  const instruction = IDL.instructions.find((candidate) => candidate.name === name);
  if (!instruction) {
    throw new Error(`unknown instruction: ${name}`);
  }
  return instruction;
}

export function instructionDiscriminator(name: string): Uint8Array {
  return new Uint8Array(getInstruction(name).discriminator);
}

export function accountDiscriminator(name: string): Uint8Array {
  const account = IDL.accounts.find((candidate) => candidate.name === name);
  if (!account) {
    throw new Error(`unknown account: ${name}`);
  }
  return new Uint8Array(account.discriminator);
}

export function eventDiscriminator(name: string): Uint8Array {
  const event = IDL.events.find((candidate) => candidate.name === name);
  if (!event) {
    throw new Error(`unknown event: ${name}`);
  }
  return new Uint8Array(event.discriminator);
}

export function getIdlType(name: string): CrashIdl["types"][number] {
  const type = IDL.types.find((candidate) => candidate.name === name);
  if (!type) {
    throw new Error(`unknown IDL type: ${name}`);
  }
  return type;
}

export function errorCode(name: string): number {
  const error = IDL.errors.find((candidate) => candidate.name === name);
  if (!error) {
    throw new Error(`unknown program error: ${name}`);
  }
  return error.code;
}

export function errorCodes(names: readonly string[]): ReadonlySet<number> {
  return new Set(names.map(errorCode));
}

export function addressBytes(value: string): Uint8Array {
  return new Uint8Array(getAddressEncoder().encode(address(value)));
}

assertCanonicalIdl();
