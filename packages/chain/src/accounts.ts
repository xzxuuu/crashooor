import { type Address, getAddressDecoder } from "@solana/kit";
import { accountDiscriminator, IDL } from "./idl";

export type AccountDataInput = Uint8Array | readonly number[] | string;

export type DecodedGameRound = {
  version: number;
  bump: number;
  roundId: bigint;
  state: "Betting" | "AwaitingFinalization" | "Finalized" | "Completed" | "Expired";
  authority: Address;
  seedCommitment: Uint8Array;
  merkleRoot: Uint8Array;
  merkleLeafIndex: bigint;
  merkleDepth: number;
  merkleTreeSize: bigint;
  merkleSiblings: Uint8Array[];
  merklePathBits: number;
  bettingStartsAt: bigint;
  bettingEndsAt: bigint;
  minFinalizeAt: bigint;
  finalizationDeadline: bigint;
  vaultSnapshotLamports: bigint;
  payoutCapLamports: bigint;
  totalStake: bigint;
  reservedPayout: bigint;
  actualPayout: bigint;
  housePnl: bigint;
  betCount: bigint;
  settledBets: bigint;
  refundedBets: bigint;
  seed: Uint8Array;
  outcomeU: bigint;
  crashBps: number;
  instantCrash: boolean;
  crashTimeMillis: bigint;
  finalizedAt: bigint;
};

export type DecodedHouseBankroll = {
  version: number;
  bump: number;
  vaultBump: number;
  mintBump: number;
  authority: Address;
  minRoundDurationSeconds: bigint;
  finalizationTimeoutSeconds: bigint;
  activeRoundId: bigint;
  hasActiveRound: boolean;
  nextRoundId: bigint;
  processing: boolean;
  batchInitialized: boolean;
  batchRoot: Uint8Array;
  batchStartIndex: bigint;
  batchNextIndex: bigint;
  batchEndIndex: bigint;
  batchDepth: number;
  batchTreeSize: bigint;
  batchLeafCount: bigint;
  lockedSol: bigint;
  reservedPayout: bigint;
  totalDeposited: bigint;
  totalWithdrawn: bigint;
  totalStake: bigint;
  totalPayout: bigint;
  totalRefunded: bigint;
  housePnl: bigint;
  /** 0 means the full 24 hour withdrawal cooldown applies. */
  cooldownOverrideSeconds: bigint;
};

export type DecodedUserBet = {
  version: number;
  bump: number;
  roundId: bigint;
  player: Address;
  stakeLamports: bigint;
  autoCashoutBps: number;
  maxPayoutLamports: bigint;
  status: "Pending" | "Won" | "Lost" | "Paid" | "Refunded";
  settledAt: bigint;
};

export type DecodedWithdrawalRequest = {
  version: number;
  bump: number;
  owner: Address;
  amount: bigint;
  requestedAt: bigint;
  unlockAt: bigint;
  /** The cooldown this request was created with, so an override is auditable. */
  cooldownSeconds: bigint;
  state: "Requested" | "Withdrawn" | "Canceled";
};

export type DecodedAccount =
  | DecodedGameRound
  | DecodedHouseBankroll
  | DecodedUserBet
  | DecodedWithdrawalRequest;

class BorshReader {
  private offset: number;

  constructor(
    private readonly data: Uint8Array,
    offset = 0,
  ) {
    this.offset = offset;
  }

  private take(length: number): Uint8Array {
    if (this.offset + length > this.data.length) {
      throw new Error("account data ended before the expected field");
    }
    const value = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  u8(): number {
    return this.take(1)[0];
  }

  bool(): boolean {
    const value = this.u8();
    if (value !== 0 && value !== 1) {
      throw new Error("invalid Borsh bool");
    }
    return value === 1;
  }

  u32(): number {
    const value = new DataView(this.data.buffer, this.data.byteOffset + this.offset, 4).getUint32(
      0,
      true,
    );
    this.offset += 4;
    return value;
  }

  u64(): bigint {
    const value = new DataView(
      this.data.buffer,
      this.data.byteOffset + this.offset,
      8,
    ).getBigUint64(0, true);
    this.offset += 8;
    return value;
  }

  i64(): bigint {
    const value = new DataView(this.data.buffer, this.data.byteOffset + this.offset, 8).getBigInt64(
      0,
      true,
    );
    this.offset += 8;
    return value;
  }

  u128(): bigint {
    const low = new DataView(this.data.buffer, this.data.byteOffset + this.offset, 8).getBigUint64(
      0,
      true,
    );
    const high = new DataView(
      this.data.buffer,
      this.data.byteOffset + this.offset + 8,
      8,
    ).getBigUint64(0, true);
    this.offset += 16;
    return (high << 64n) | low;
  }

  i128(): bigint {
    const value = this.u128();
    return BigInt.asIntN(128, value);
  }

  fixed(length: number): Uint8Array {
    return new Uint8Array(this.take(length));
  }

  fixedArray<T>(length: number, read: (reader: BorshReader) => T): T[] {
    return Array.from({ length }, () => read(this));
  }

  address(): Address {
    return getAddressDecoder().decode(this.fixed(32));
  }
}

function asBytes(value: AccountDataInput): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (typeof value === "string") {
    const binary = atob(value);
    const output = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      output[index] = binary.charCodeAt(index);
    }
    return output;
  }
  return new Uint8Array(value);
}

function verifyDiscriminator(name: string, data: Uint8Array): void {
  const expected = accountDiscriminator(name);
  if (data.length < expected.length) {
    throw new Error(`account data is too short for ${name}`);
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (data[index] !== expected[index]) {
      throw new Error(`account discriminator mismatch for ${name}`);
    }
  }
}

function decodeGameRound(reader: BorshReader): DecodedGameRound {
  const version = reader.u8();
  const bump = reader.u8();
  const roundId = reader.u64();
  const stateIndex = reader.u8();
  const states = ["Betting", "AwaitingFinalization", "Finalized", "Completed", "Expired"] as const;
  const state = states[stateIndex];
  if (!state) {
    throw new Error("invalid round state");
  }
  return {
    version,
    bump,
    roundId,
    state,
    authority: reader.address(),
    seedCommitment: reader.fixed(32),
    merkleRoot: reader.fixed(32),
    merkleLeafIndex: reader.u64(),
    merkleDepth: reader.u8(),
    merkleTreeSize: reader.u64(),
    merkleSiblings: reader.fixedArray(24, (item) => item.fixed(32)),
    merklePathBits: reader.u32(),
    bettingStartsAt: reader.i64(),
    bettingEndsAt: reader.i64(),
    minFinalizeAt: reader.i64(),
    finalizationDeadline: reader.i64(),
    vaultSnapshotLamports: reader.u64(),
    payoutCapLamports: reader.u64(),
    totalStake: reader.u64(),
    reservedPayout: reader.u64(),
    actualPayout: reader.u64(),
    housePnl: reader.i128(),
    betCount: reader.u64(),
    settledBets: reader.u64(),
    refundedBets: reader.u64(),
    seed: reader.fixed(32),
    outcomeU: reader.u64(),
    crashBps: reader.u32(),
    instantCrash: reader.bool(),
    crashTimeMillis: reader.u64(),
    finalizedAt: reader.i64(),
  };
}

function decodeHouseBankroll(reader: BorshReader): DecodedHouseBankroll {
  return {
    version: reader.u8(),
    bump: reader.u8(),
    vaultBump: reader.u8(),
    mintBump: reader.u8(),
    authority: reader.address(),
    minRoundDurationSeconds: reader.u64(),
    finalizationTimeoutSeconds: reader.u64(),
    activeRoundId: reader.u64(),
    hasActiveRound: reader.bool(),
    nextRoundId: reader.u64(),
    processing: reader.bool(),
    batchInitialized: reader.bool(),
    batchRoot: reader.fixed(32),
    batchStartIndex: reader.u64(),
    batchNextIndex: reader.u64(),
    batchEndIndex: reader.u64(),
    batchDepth: reader.u8(),
    batchTreeSize: reader.u64(),
    batchLeafCount: reader.u64(),
    lockedSol: reader.u64(),
    reservedPayout: reader.u64(),
    totalDeposited: reader.u64(),
    totalWithdrawn: reader.u64(),
    totalStake: reader.u64(),
    totalPayout: reader.u64(),
    totalRefunded: reader.u64(),
    housePnl: reader.i128(),
    cooldownOverrideSeconds: reader.i64(),
  };
}

function decodeUserBet(reader: BorshReader): DecodedUserBet {
  const version = reader.u8();
  const bump = reader.u8();
  const roundId = reader.u64();
  const player = reader.address();
  const stakeLamports = reader.u64();
  const autoCashoutBps = reader.u32();
  const maxPayoutLamports = reader.u64();
  const statuses = ["Pending", "Won", "Lost", "Paid", "Refunded"] as const;
  const status = statuses[reader.u8()];
  if (!status) {
    throw new Error("invalid bet status");
  }
  return {
    version,
    bump,
    roundId,
    player,
    stakeLamports,
    autoCashoutBps,
    maxPayoutLamports,
    status,
    settledAt: reader.i64(),
  };
}

function decodeWithdrawalRequest(reader: BorshReader): DecodedWithdrawalRequest {
  const states = ["Requested", "Withdrawn", "Canceled"] as const;
  const version = reader.u8();
  const bump = reader.u8();
  const owner = reader.address();
  const amount = reader.u64();
  const requestedAt = reader.i64();
  const unlockAt = reader.i64();
  const cooldownSeconds = reader.i64();
  const state = states[reader.u8()];
  if (!state) {
    throw new Error("invalid withdrawal state");
  }
  return {
    version,
    bump,
    owner,
    amount,
    requestedAt,
    unlockAt,
    cooldownSeconds,
    state,
  };
}

export function decodeAccount(name: string, value: AccountDataInput): DecodedAccount {
  const data = asBytes(value);
  verifyDiscriminator(name, data);
  const reader = new BorshReader(data, 8);
  if (name === "GameRound") {
    return decodeGameRound(reader);
  }
  if (name === "HouseBankroll") {
    return decodeHouseBankroll(reader);
  }
  if (name === "UserBet") {
    return decodeUserBet(reader);
  }
  if (name === "WithdrawalRequest") {
    return decodeWithdrawalRequest(reader);
  }
  throw new Error(`unsupported account decoder: ${name}`);
}

export function decodeKnownAccount(value: AccountDataInput): DecodedAccount {
  const data = asBytes(value);
  for (const account of IDL.accounts) {
    const discriminator = accountDiscriminator(account.name);
    if (
      data.length >= discriminator.length &&
      discriminator.every((value, index) => data[index] === value)
    ) {
      return decodeAccount(account.name, data);
    }
  }
  throw new Error("unknown account discriminator");
}
