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
  type Mint,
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

/**
 * The hSOL mint must be a real, program controlled SPL mint.
 *
 * It is deliberately not checked with assertProgramAccount. An SPL mint is owned by
 * the token program, never by the program that controls it, so requiring our own
 * program id here rejected the one correct mint on devnet and made every balance
 * read fail. What actually makes the mint safe is the same set of conditions the
 * program enforces in validate_mint_account: the token program owns it, it has nine
 * decimals to match the lamport ratio, our house PDA is the mint authority so
 * nothing else can mint, and there is no freeze authority so a holder can never be
 * locked out of their own position.
 */
export function assertHsolMint(
  account: { programAddress: Address; data: Mint },
  houseAddress: string,
): void {
  if (String(account.programAddress) !== TOKEN_PROGRAM_ADDRESS) {
    throw new Error("hSOL mint account is not owned by the SPL token program");
  }
  const mint = account.data;
  if (mint.decimals !== 9) {
    throw new Error("hSOL mint decimals are not 9");
  }
  if (!mint.isInitialized) {
    throw new Error("hSOL mint is not initialized");
  }
  const authority = mint.mintAuthority;
  if (authority.__option !== "Some" || String(authority.value) !== houseAddress) {
    throw new Error("hSOL mint authority is not the house account");
  }
  if (mint.freezeAuthority.__option === "Some") {
    throw new Error("hSOL mint has a freeze authority, holders could be locked out");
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
  assertHsolMint(mintAccount, String(housePda[0]));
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
  const request = decodeAccount("WithdrawalRequest", account.data) as DecodedWithdrawalRequest;
  // Same reasoning as the bet read: the derived address commits to this owner, and
  // a decoder that disagrees about the layout must fail here rather than hand back a
  // cooldown and an amount that belong to somebody else's request.
  if (request.version !== 1 || String(request.owner) !== owner) {
    throw new Error("Withdrawal request identity is invalid");
  }
  return request;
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
  const bet = decodeAccount("UserBet", account.data) as DecodedUserBet;
  assertUserBetIdentity(bet, roundId, owner);
  return bet;
}

/**
 * Checks a decoded bet belongs to the round and owner it was requested for.
 *
 * The address was derived from both, so the contents are expected to name them too. The
 * check is not redundant: it is what makes a decoder that is wrong about a field layout
 * fail loudly instead of reporting a plausible bet belonging to somebody else, which is
 * the difference between "your bet lost" and someone else's stake shown as yours.
 *
 * Exported so it can be tested on its own. The RPC client cannot be stubbed under the test
 * runner, so testing this through the network path is not possible, and an untested guard
 * on a money read is exactly the thing that should not be left to inspection.
 */
export function assertUserBetIdentity(
  bet: Pick<DecodedUserBet, "version" | "roundId" | "player">,
  roundId: bigint,
  owner: string,
): void {
  if (bet.version !== 1 || bet.roundId !== roundId || String(bet.player) !== owner) {
    throw new Error("User bet identity is invalid");
  }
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
