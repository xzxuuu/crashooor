import {
  buildCancelWithdraw,
  buildCloseBetting,
  buildCommitGameRound,
  buildCompleteRound,
  buildDeposit,
  buildExpireRound,
  buildFinalizeRound,
  buildInitializeSeedBatch,
  buildPlaceBet,
  buildRefundExpiredRound,
  buildRequestWithdraw,
  buildSettleCashout,
  buildWithdraw,
  deriveAssociatedTokenAddress,
  deriveGameRound,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
  deriveUserBet,
  deriveWithdrawalEscrow,
  deriveWithdrawalRequest,
} from "@crashooor/chain";
import { MAX_MERKLE_DEPTH } from "@crashooor/protocol/constants";
import type { TransactionSigner } from "@solana/kit";
import type { JobAction, JobRecord } from "./jobs";
import type { BuildTransactionInput, InstructionResolver } from "./submitter";

export type SignerPolicy = "authority" | "permissionless" | "player";

export const JOB_SIGNER_POLICY: Readonly<Record<JobAction, SignerPolicy>> = {
  initialize_seed_batch: "authority",
  commit_game_round: "authority",
  close_betting: "permissionless",
  finalize_round: "authority",
  place_bet: "player",
  settle_cashout: "permissionless",
  expire_round: "permissionless",
  complete_round: "permissionless",
  refund_expired_round: "permissionless",
  deposit: "player",
  request_withdraw: "player",
  cancel_withdraw: "player",
  withdraw: "player",
};

/**
 * Compute unit limits per action.
 *
 * finalize_round is at the cap the runtime permits because it is the only action whose
 * cost depends on the seed batch: it verifies a Merkle proof, so the work grows with the
 * batch depth, and the depth is configurable well past ten. At 200,000 units a depth ten
 * reveal ran out of compute and failed on chain as ProgramFailedToComplete, with no
 * program logs to say so, because the relayer broadcasts without preflight. Every round
 * then expired instead of being revealed. It runs once per round, so the cap costs
 * nothing that matters and no batch depth can break it.
 */
export const DEFAULT_COMPUTE_UNIT_LIMITS: Readonly<Record<JobAction, number>> = {
  initialize_seed_batch: 120_000,
  commit_game_round: 260_000,
  close_betting: 90_000,
  finalize_round: 1_400_000,
  place_bet: 260_000,
  settle_cashout: 280_000,
  expire_round: 90_000,
  complete_round: 90_000,
  refund_expired_round: 280_000,
  deposit: 220_000,
  request_withdraw: 280_000,
  cancel_withdraw: 280_000,
  withdraw: 300_000,
};

export class ResolverPayloadError extends Error {
  readonly code = "relay_payload_invalid";

  constructor(action: JobAction, detail: string) {
    super(`relay payload rejected for ${action}: ${detail}`);
    this.name = "ResolverPayloadError";
  }
}

export class PlayerSignerUnavailableError extends Error {
  readonly code = "relay_player_signer_unavailable";

  constructor(action: JobAction, player: string) {
    super(`player signature is required for ${action} and was not supplied for ${player}`);
    this.name = "PlayerSignerUnavailableError";
  }
}

export class PlayerSignerMismatchError extends Error {
  readonly code = "relay_player_signer_mismatch";

  constructor(action: JobAction, expected: string, actual: string) {
    super(`player signer for ${action} does not match the job player: ${actual} != ${expected}`);
    this.name = "PlayerSignerMismatchError";
  }
}

export type PlayerSignerProvider = {
  signerFor(job: JobRecord, player: string): Promise<TransactionSigner | null>;
};

export class UnavailablePlayerSignerProvider implements PlayerSignerProvider {
  async signerFor(): Promise<TransactionSigner | null> {
    return null;
  }
}

export type ChainResolverOptions = {
  authority: TransactionSigner;
  payer?: TransactionSigner;
  playerSigners?: PlayerSignerProvider;
  priorityFeeMicroLamports?: bigint;
  priorityFeeCapMicroLamports?: bigint;
  computeUnitLimits?: Partial<Record<JobAction, number>>;
};

const U64_MAX = (1n << 64n) - 1n;
const ADDRESS_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const HEX_PATTERN = /^[0-9a-fA-F]+$/;

function field(payload: Record<string, unknown>, key: string): unknown {
  const value = payload[key];
  if (value === undefined || value === null) {
    throw new Error(`missing field ${key}`);
  }
  return value;
}

function readUint(payload: Record<string, unknown>, key: string, action: JobAction): bigint {
  let value: unknown;
  try {
    value = field(payload, key);
  } catch (error) {
    throw new ResolverPayloadError(action, error instanceof Error ? error.message : "missing");
  }
  let parsed: bigint;
  if (typeof value === "bigint") {
    parsed = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new ResolverPayloadError(action, `${key} must be a non-negative safe integer`);
    }
    parsed = BigInt(value);
  } else if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    parsed = BigInt(value);
  } else {
    throw new ResolverPayloadError(action, `${key} must be an unsigned integer`);
  }
  if (parsed < 0n || parsed > U64_MAX) {
    throw new ResolverPayloadError(action, `${key} is outside the u64 range`);
  }
  return parsed;
}

function readRoundId(job: JobRecord, action: JobAction): bigint {
  const fromJob = job.roundId;
  if (fromJob !== null && /^(0|[1-9][0-9]*)$/.test(fromJob)) {
    return BigInt(fromJob);
  }
  const fromPayload = job.payload.roundId;
  if (fromPayload === undefined || fromPayload === null) {
    throw new ResolverPayloadError(action, "roundId is required");
  }
  return readUint(job.payload, "roundId", action);
}

function decodeHex(value: string, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function readBytes(
  payload: Record<string, unknown>,
  key: string,
  length: number,
  action: JobAction,
) {
  let value: unknown;
  try {
    value = field(payload, key);
  } catch (error) {
    throw new ResolverPayloadError(action, error instanceof Error ? error.message : "missing");
  }
  let bytes: Uint8Array;
  if (value instanceof Uint8Array) {
    bytes = new Uint8Array(value);
  } else if (Array.isArray(value)) {
    if (
      !value.every(
        (entry) => Number.isInteger(entry) && (entry as number) >= 0 && (entry as number) <= 255,
      )
    ) {
      throw new ResolverPayloadError(action, `${key} byte array is invalid`);
    }
    bytes = new Uint8Array(value as number[]);
  } else if (typeof value === "string") {
    if (HEX_PATTERN.test(value) && value.length === length * 2) {
      bytes = decodeHex(value, length);
    } else {
      let decoded: Uint8Array;
      try {
        decoded = new Uint8Array(Buffer.from(value, "base64"));
      } catch {
        throw new ResolverPayloadError(action, `${key} must be hex or base64`);
      }
      if (decoded.length !== length) {
        throw new ResolverPayloadError(action, `${key} must decode to ${length} bytes`);
      }
      bytes = decoded;
    }
  } else {
    throw new ResolverPayloadError(action, `${key} must be a byte string`);
  }
  if (bytes.length !== length) {
    throw new ResolverPayloadError(action, `${key} must be exactly ${length} bytes`);
  }
  return bytes;
}

function readProofLevel(value: unknown, index: number, action: JobAction): Uint8Array {
  if (value instanceof Uint8Array && value.length === 32) return new Uint8Array(value);
  if (Array.isArray(value) && value.length === 32) return new Uint8Array(value as number[]);
  if (typeof value === "string" && HEX_PATTERN.test(value) && value.length === 64) {
    return decodeHex(value, 32);
  }
  throw new ResolverPayloadError(action, `merkleSiblings[${index}] must be 32 bytes`);
}

function readProof(payload: Record<string, unknown>, action: JobAction): Uint8Array[] {
  const value = payload.merkleSiblings;
  if (!Array.isArray(value)) {
    throw new ResolverPayloadError(action, "merkleSiblings must be an array");
  }
  if (value.length > MAX_MERKLE_DEPTH) {
    throw new ResolverPayloadError(action, `merkleSiblings exceeds depth ${MAX_MERKLE_DEPTH}`);
  }
  const levels: Uint8Array[] = Array.from({ length: MAX_MERKLE_DEPTH }, () => new Uint8Array(32));
  value.forEach((entry, index) => {
    levels[index] = readProofLevel(entry, index, action);
  });
  return levels;
}

function readBps(payload: Record<string, unknown>, key: string, action: JobAction): number {
  const value = field(payload, key);
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ResolverPayloadError(action, `${key} must be a non-negative integer`);
  }
  if (value !== 0 && (value < 10_000 || value > 999_999)) {
    throw new ResolverPayloadError(action, `${key} must be 0 or within 10000..=999999`);
  }
  return value;
}

function readPlayer(job: JobRecord, action: JobAction): string {
  const player = job.player;
  if (typeof player !== "string" || !ADDRESS_PATTERN.test(player)) {
    throw new ResolverPayloadError(action, "job player address is required");
  }
  return player;
}

function readAmount(payload: Record<string, unknown>, action: JobAction): bigint {
  const amount = readUint(payload, "amount", action);
  if (amount <= 0n) {
    throw new ResolverPayloadError(action, "amount must be greater than zero");
  }
  return amount;
}

function readPositive(payload: Record<string, unknown>, key: string, action: JobAction): bigint {
  const value = readUint(payload, key, action);
  if (value <= 0n) {
    throw new ResolverPayloadError(action, `${key} must be greater than zero`);
  }
  return value;
}

export class ChainInstructionResolver implements InstructionResolver {
  private readonly options: ChainResolverOptions;

  constructor(options: ChainResolverOptions) {
    if (!options.authority) {
      throw new Error("relay authority signer is required");
    }
    this.options = options;
  }

  private computeUnitLimit(action: JobAction): number {
    const override = this.options.computeUnitLimits?.[action];
    const limit = override ?? DEFAULT_COMPUTE_UNIT_LIMITS[action];
    if (!Number.isInteger(limit) || limit < 1_000 || limit > 1_400_000) {
      throw new Error(`compute unit limit for ${action} is outside the permitted range`);
    }
    return limit;
  }

  private priorityFee(): bigint {
    const fee = this.options.priorityFeeMicroLamports ?? 0n;
    if (fee < 0n) {
      throw new Error("priority fee must not be negative");
    }
    const cap = this.options.priorityFeeCapMicroLamports;
    if (cap !== undefined && fee > cap) {
      throw new Error("priority fee exceeds configured cap");
    }
    return fee;
  }

  private async playerSigner(job: JobRecord, action: JobAction): Promise<TransactionSigner> {
    const player = readPlayer(job, action);
    const provider = this.options.playerSigners ?? new UnavailablePlayerSignerProvider();
    const signer = await provider.signerFor(job, player);
    if (!signer) {
      throw new PlayerSignerUnavailableError(action, player);
    }
    if (String(signer.address) !== player) {
      throw new PlayerSignerMismatchError(action, player, String(signer.address));
    }
    return signer;
  }

  private async playerTokenAccounts(player: string, mint: string) {
    const escrow = await deriveWithdrawalEscrow(player);
    const [ownerHsol, escrowHsol] = await Promise.all([
      deriveAssociatedTokenAddress(player, mint),
      deriveAssociatedTokenAddress(escrow[0], mint),
    ]);
    return { ownerHsol: ownerHsol[0], escrow: escrow[0], escrowHsol: escrowHsol[0] };
  }

  async resolve(job: JobRecord): Promise<BuildTransactionInput> {
    const action = job.action;
    const policy = JOB_SIGNER_POLICY[action];
    if (!policy) {
      throw new ResolverPayloadError(action, "action has no signer policy");
    }
    const [house, vault, mint] = await Promise.all([
      deriveHouseBankroll(),
      deriveHouseBankrollVault(),
      deriveHsolMint(),
    ]);
    const payer = this.options.payer ?? this.options.authority;
    const signers: TransactionSigner[] = [payer];
    const priorityFeeMicroLamports = this.priorityFee();
    const computeUnitLimit = this.computeUnitLimit(action);
    const build = (instructions: BuildTransactionInput["instructions"]): BuildTransactionInput => ({
      instructions,
      feePayer: payer,
      signers,
      priorityFeeMicroLamports,
      computeUnitLimit,
    });
    const mintAddress = mint[0];

    if (action === "initialize_seed_batch") {
      const depth = readUint(job.payload, "depth", action);
      if (depth < 1n || depth > BigInt(MAX_MERKLE_DEPTH)) {
        throw new ResolverPayloadError(action, "depth must be within 1..=24");
      }
      return build([
        buildInitializeSeedBatch({
          house: house[0],
          authority: { address: this.options.authority.address, signer: this.options.authority },
          root: readBytes(job.payload, "root", 32, action),
          startIndex: readUint(job.payload, "startIndex", action),
          leafCount: readUint(job.payload, "leafCount", action),
          depth: Number(depth),
        }),
      ]);
    }

    switch (action) {
      case "commit_game_round": {
        const roundId = readRoundId(job, action);
        const round = await deriveGameRound(roundId);
        signers.push(this.options.authority);
        return build([
          buildCommitGameRound({
            payer: { address: payer.address, signer: payer },
            house: house[0],
            authority: { address: this.options.authority.address, signer: this.options.authority },
            vault: vault[0],
            round: round[0],
            roundId,
            seedCommitment: readBytes(job.payload, "seedCommitment", 32, action),
            merkleSiblings: readProof(job.payload, action),
            bettingDurationSeconds: readPositive(job.payload, "bettingDurationSeconds", action),
          }),
        ]);
      }
      case "finalize_round": {
        const roundId = readRoundId(job, action);
        const round = await deriveGameRound(roundId);
        signers.push(this.options.authority);
        return build([
          buildFinalizeRound({
            house: house[0],
            authority: { address: this.options.authority.address, signer: this.options.authority },
            round: round[0],
            roundId,
            seed: readBytes(job.payload, "seed", 32, action),
          }),
        ]);
      }
      case "close_betting": {
        const roundId = readRoundId(job, action);
        return build([buildCloseBetting({ round: (await deriveGameRound(roundId))[0], roundId })]);
      }
      case "expire_round": {
        const roundId = readRoundId(job, action);
        return build([
          buildExpireRound({
            house: house[0],
            round: (await deriveGameRound(roundId))[0],
            roundId,
          }),
        ]);
      }
      case "complete_round": {
        const roundId = readRoundId(job, action);
        return build([
          buildCompleteRound({
            house: house[0],
            round: (await deriveGameRound(roundId))[0],
            roundId,
          }),
        ]);
      }
      case "settle_cashout":
      case "refund_expired_round": {
        const roundId = readRoundId(job, action);
        const round = await deriveGameRound(roundId);
        const player = readPlayer(job, action);
        const bet = await deriveUserBet(roundId, player);
        const accounts = {
          house: house[0],
          round: round[0],
          bet: bet[0],
          vault: vault[0],
          hsol_mint: mintAddress,
          player,
          roundId,
        };
        return build([
          action === "settle_cashout"
            ? buildSettleCashout(accounts)
            : buildRefundExpiredRound(accounts),
        ]);
      }
      case "place_bet": {
        const roundId = readRoundId(job, action);
        const round = await deriveGameRound(roundId);
        const player = await this.playerSigner(job, action);
        const bet = await deriveUserBet(roundId, readPlayer(job, action));
        signers.push(player);
        return build([
          buildPlaceBet({
            player: { address: player.address, signer: player },
            house: house[0],
            round: round[0],
            vault: vault[0],
            hsol_mint: mintAddress,
            bet: bet[0],
            roundId,
            stakeLamports: readAmount(job.payload, action),
            autoCashoutBps: readBps(job.payload, "autoCashoutBps", action),
          }),
        ]);
      }
      case "deposit": {
        const player = await this.playerSigner(job, action);
        const address = String(player.address);
        const recipient = await deriveAssociatedTokenAddress(address, mintAddress);
        signers.push(player);
        return build([
          buildDeposit({
            depositor: { address: player.address, signer: player },
            recipient: recipient[0],
            house: house[0],
            vault: vault[0],
            hsol_mint: mintAddress,
            amount: readAmount(job.payload, action),
          }),
        ]);
      }
      case "request_withdraw":
      case "cancel_withdraw":
      case "withdraw": {
        const player = await this.playerSigner(job, action);
        const address = String(player.address);
        const { ownerHsol, escrow, escrowHsol } = await this.playerTokenAccounts(
          address,
          mintAddress,
        );
        const request = await deriveWithdrawalRequest(address);
        signers.push(player);
        if (action === "request_withdraw") {
          return build([
            buildRequestWithdraw({
              owner: { address: player.address, signer: player },
              house: house[0],
              vault: vault[0],
              hsol_mint: mintAddress,
              owner_hsol: ownerHsol,
              escrow,
              escrow_hsol: escrowHsol,
              request: request[0],
              amount: readAmount(job.payload, action),
            }),
          ]);
        }
        if (action === "cancel_withdraw") {
          return build([
            buildCancelWithdraw({
              house: house[0],
              request: request[0],
              owner: { address: player.address, signer: player },
              hsol_mint: mintAddress,
              escrow_hsol: escrowHsol,
              owner_hsol: ownerHsol,
              escrow,
            }),
          ]);
        }
        return build([
          buildWithdraw({
            house: house[0],
            request: request[0],
            owner: { address: player.address, signer: player },
            hsol_mint: mintAddress,
            vault: vault[0],
            escrow,
            escrow_hsol: escrowHsol,
          }),
        ]);
      }
      default:
        throw new ResolverPayloadError(action, "action is not relayable");
    }
  }
}

export function createChainInstructionResolver(options: ChainResolverOptions): InstructionResolver {
  return new ChainInstructionResolver(options);
}
