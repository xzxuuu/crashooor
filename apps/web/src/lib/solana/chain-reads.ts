import {
  type DecodedGameRound,
  type DecodedHouseBankroll,
  type DecodedUserBet,
  type DecodedWithdrawalRequest,
  decodeAccount,
  deriveGameRound,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
  deriveUserBet,
  deriveWithdrawalRequest,
  PROGRAM_ID,
} from "@crashooor/chain";
import {
  type Address,
  address,
  type ClusterUrl,
  createSolanaRpc,
  fetchEncodedAccount,
} from "@solana/kit";
import {
  fetchMaybeMint,
  fetchMaybeToken,
  findAssociatedTokenPda,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { formatIntegerRatio } from "@/lib/format/amount";

export type CanonicalBankroll = {
  initialized: boolean;
  house: DecodedHouseBankroll | null;
  vaultLamports: bigint | null;
  hsolSupply: bigint | null;
  hsolDecimals: number | null;
  exchangeRate: string | null;
  vaultAddress: string;
  mintAddress: string;
  slot: string | null;
};

export type UserBalances = {
  solLamports: bigint | null;
  hsolBaseUnits: bigint | null;
  hsolAta: string | null;
  status: "live" | "error";
  error: string | null;
};

function rpcFor(url: string) {
  return createSolanaRpc(url as ClusterUrl);
}

function assertProgramAccount(account: { programAddress: string }, name: string): void {
  if (String(account.programAddress) !== PROGRAM_ID) {
    throw new Error(`${name} is not owned by the configured program`);
  }
}

export async function readCanonicalBankroll(
  rpcUrl: string,
  signal?: AbortSignal,
): Promise<CanonicalBankroll> {
  const rpc = rpcFor(rpcUrl);
  const [housePda, vaultPda, mintPda] = await Promise.all([
    deriveHouseBankroll(),
    deriveHouseBankrollVault(),
    deriveHsolMint(),
  ]);
  const [houseAccount, balanceResponse, mintAccount, slotResponse] = await Promise.all([
    fetchEncodedAccount(rpc, housePda[0], { commitment: "finalized", abortSignal: signal }),
    rpc.getBalance(vaultPda[0], { commitment: "finalized" }).send({ abortSignal: signal }),
    fetchMaybeMint(rpc, mintPda[0], { commitment: "finalized", abortSignal: signal }),
    rpc.getSlot({ commitment: "finalized" }).send({ abortSignal: signal }),
  ]);
  if (!houseAccount.exists || !mintAccount.exists) {
    return {
      initialized: false,
      house: null,
      vaultLamports: null,
      hsolSupply: null,
      hsolDecimals: null,
      exchangeRate: null,
      vaultAddress: String(vaultPda[0]),
      mintAddress: String(mintPda[0]),
      slot: String(slotResponse),
    };
  }
  assertProgramAccount(houseAccount, "House account");
  assertProgramAccount(mintAccount, "hSOL mint account");
  const house = decodeAccount("HouseBankroll", houseAccount.data);
  if (house.version !== 1) throw new Error("House account version is unsupported");
  const hsolSupply = mintAccount.data.supply;
  const vaultLamports = balanceResponse.value;
  const decimals = mintAccount.data.decimals;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) {
    throw new Error("hSOL mint decimals are invalid");
  }
  const exchangeRate = formatIntegerRatio(
    vaultLamports * 10n ** BigInt(decimals),
    hsolSupply * 1_000_000_000n,
  );
  return {
    initialized: true,
    house: house as DecodedHouseBankroll,
    vaultLamports,
    hsolSupply,
    hsolDecimals: decimals,
    exchangeRate,
    vaultAddress: String(vaultPda[0]),
    mintAddress: String(mintPda[0]),
    slot: String(slotResponse),
  };
}

export async function readUserBalances(
  rpcUrl: string,
  owner: string,
  signal?: AbortSignal,
): Promise<UserBalances> {
  const rpc = rpcFor(rpcUrl);
  try {
    const mintPda = await deriveHsolMint();
    const [ata] = await findAssociatedTokenPda({
      owner: address(owner),
      mint: mintPda[0],
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const [solResponse, tokenAccount] = await Promise.all([
      rpc.getBalance(address(owner), { commitment: "finalized" }).send({ abortSignal: signal }),
      fetchMaybeToken(rpc, ata, { commitment: "finalized", abortSignal: signal }),
    ]);
    return {
      solLamports: solResponse.value,
      hsolBaseUnits: tokenAccount.exists ? tokenAccount.data.amount : 0n,
      hsolAta: String(ata),
      status: "live",
      error: null,
    };
  } catch (error) {
    return {
      solLamports: null,
      hsolBaseUnits: null,
      hsolAta: null,
      status: "error",
      error: error instanceof Error ? error.message : "Unable to read wallet balances",
    };
  }
}

export async function readWithdrawal(
  rpcUrl: string,
  owner: string,
  signal?: AbortSignal,
): Promise<DecodedWithdrawalRequest | null> {
  const rpc = rpcFor(rpcUrl);
  const requestPda = await deriveWithdrawalRequest(owner);
  const account = await fetchEncodedAccount(rpc, requestPda[0], {
    commitment: "finalized",
    abortSignal: signal,
  });
  if (!account.exists) return null;
  assertProgramAccount(account, "Withdrawal request account");
  return decodeAccount("WithdrawalRequest", account.data) as DecodedWithdrawalRequest;
}

export async function readUserBet(
  rpcUrl: string,
  owner: string,
  roundId: bigint,
  signal?: AbortSignal,
): Promise<DecodedUserBet | null> {
  const rpc = rpcFor(rpcUrl);
  const betPda = await deriveUserBet(roundId, owner);
  const account = await fetchEncodedAccount(rpc, betPda[0], {
    commitment: "finalized",
    abortSignal: signal,
  });
  if (!account.exists) return null;
  assertProgramAccount(account, "User bet account");
  return decodeAccount("UserBet", account.data) as DecodedUserBet;
}

export async function readRound(
  rpcUrl: string,
  roundId: bigint,
  signal?: AbortSignal,
): Promise<DecodedGameRound | null> {
  const rpc = rpcFor(rpcUrl);
  const roundPda = await deriveGameRound(roundId);
  const account = await fetchEncodedAccount(rpc, roundPda[0], {
    commitment: "finalized",
    abortSignal: signal,
  });
  if (!account.exists) return null;
  assertProgramAccount(account, "Game round account");
  const round = decodeAccount("GameRound", account.data) as DecodedGameRound;
  if (round.version !== 1 || round.roundId !== roundId) {
    throw new Error("Game round identity is invalid");
  }
  return round;
}

export function asAddress(value: string): Address {
  return address(value);
}
