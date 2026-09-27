import { u64LE } from "@crashooor/protocol/bytes";
import { type Address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { PROGRAM_ADDRESS } from "./idl";

export const PDA_SEEDS = {
  houseBankroll: "house_bankroll",
  houseBankrollVault: "house_bankroll_vault",
  hsolMint: "hsol_mint",
  gameRound: "game_round",
  userBet: "user_bet",
  withdrawalEscrow: "withdrawal_escrow",
  withdrawalRequest: "withdrawal",
} as const;

export const TOKEN_PROGRAM_ADDRESS = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address;
export const ASSOCIATED_TOKEN_PROGRAM_ADDRESS =
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" as Address;

export type Pda = readonly [Address, number];

export async function deriveHouseBankroll(): Promise<Pda> {
  return getProgramDerivedAddress({
    programAddress: PROGRAM_ADDRESS,
    seeds: [PDA_SEEDS.houseBankroll],
  });
}

export async function deriveHouseBankrollVault(): Promise<Pda> {
  return getProgramDerivedAddress({
    programAddress: PROGRAM_ADDRESS,
    seeds: [PDA_SEEDS.houseBankrollVault],
  });
}

export async function deriveHsolMint(): Promise<Pda> {
  return getProgramDerivedAddress({ programAddress: PROGRAM_ADDRESS, seeds: [PDA_SEEDS.hsolMint] });
}

export async function deriveGameRound(roundId: bigint | number): Promise<Pda> {
  return getProgramDerivedAddress({
    programAddress: PROGRAM_ADDRESS,
    seeds: [PDA_SEEDS.gameRound, u64LE(roundId)],
  });
}

export async function deriveUserBet(roundId: bigint | number, player: string): Promise<Pda> {
  return getProgramDerivedAddress({
    programAddress: PROGRAM_ADDRESS,
    seeds: [PDA_SEEDS.userBet, u64LE(roundId), getAddressEncoder().encode(player as never)],
  });
}

export async function deriveWithdrawalEscrow(owner: string): Promise<Pda> {
  return getProgramDerivedAddress({
    programAddress: PROGRAM_ADDRESS,
    seeds: [PDA_SEEDS.withdrawalEscrow, getAddressEncoder().encode(owner as never)],
  });
}

export async function deriveWithdrawalRequest(owner: string): Promise<Pda> {
  return getProgramDerivedAddress({
    programAddress: PROGRAM_ADDRESS,
    seeds: [PDA_SEEDS.withdrawalRequest, getAddressEncoder().encode(owner as never)],
  });
}

export async function deriveAssociatedTokenAddress(
  owner: string,
  mint: string,
  tokenProgram: string = TOKEN_PROGRAM_ADDRESS,
): Promise<Pda> {
  return getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
    seeds: [
      getAddressEncoder().encode(owner as never),
      getAddressEncoder().encode(tokenProgram as never),
      getAddressEncoder().encode(mint as never),
    ],
  });
}

export async function deriveAllPdas(
  roundId: bigint | number,
  player: string,
  owner: string,
): Promise<{
  houseBankroll: Pda;
  houseBankrollVault: Pda;
  hsolMint: Pda;
  gameRound: Pda;
  userBet: Pda;
  withdrawalEscrow: Pda;
  withdrawalRequest: Pda;
}> {
  const [
    houseBankroll,
    houseBankrollVault,
    hsolMint,
    gameRound,
    userBet,
    withdrawalEscrow,
    withdrawalRequest,
  ] = await Promise.all([
    deriveHouseBankroll(),
    deriveHouseBankrollVault(),
    deriveHsolMint(),
    deriveGameRound(roundId),
    deriveUserBet(roundId, player),
    deriveWithdrawalEscrow(owner),
    deriveWithdrawalRequest(owner),
  ]);
  return {
    houseBankroll,
    houseBankrollVault,
    hsolMint,
    gameRound,
    userBet,
    withdrawalEscrow,
    withdrawalRequest,
  };
}
