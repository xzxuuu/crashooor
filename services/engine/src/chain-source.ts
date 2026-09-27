import {
  type DecodedGameRound,
  type DecodedHouseBankroll,
  type DecodedUserBet,
  decodeAccount,
  deriveGameRound,
  deriveHouseBankroll,
  PROGRAM_ADDRESS,
} from "@crashooor/chain";
import { createSolanaRpc } from "@solana/kit";
import type { ChainView } from "./observer";

const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111";
const CLOCK_UNIX_TIMESTAMP_OFFSET = 36;
const ROUND_ID_OFFSET = 10;
const ROUND_ID_LENGTH = 8;

type AccountData = { data: [string, string] };
type ProgramAccount = { pubkey: string; account: AccountData };

export type ChainRpcPort = {
  getAccountInfo: (
    address: string,
    config: { encoding: string; commitment?: string },
  ) => { send: () => Promise<unknown> };
  getProgramAccounts: (
    programId: string,
    config: Record<string, unknown>,
  ) => { send: () => Promise<unknown> };
};

function unwrap<T>(response: unknown): T {
  if (typeof response === "object" && response !== null && "value" in response) {
    return (response as { value: T }).value;
  }
  return response as T;
}

function bytesOf(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

function roundIdFilter(roundId: bigint): { memcmp: { offset: number; bytes: string } } {
  const encoded = new Uint8Array(ROUND_ID_LENGTH);
  let remaining = roundId;
  for (let index = 0; index < ROUND_ID_LENGTH; index += 1) {
    encoded[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return { memcmp: { offset: ROUND_ID_OFFSET, bytes: Buffer.from(encoded).toString("base64") } };
}

function readUnixSeconds(data: Uint8Array): number | null {
  if (data.length < CLOCK_UNIX_TIMESTAMP_OFFSET + 8) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return Number(view.getBigInt64(CLOCK_UNIX_TIMESTAMP_OFFSET, true));
}

/**
 * Reads the protocol's on chain view: the house, the active round and every
 * bet placed on it. Account reads are pinned to confirmed so the observer
 * never plans from state the relayer cannot yet see.
 */
export class ChainStateReader {
  constructor(
    private readonly rpc: ChainRpcPort,
    private readonly programId: string = PROGRAM_ADDRESS,
  ) {}

  async read(): Promise<ChainView> {
    const house = await this.readHouse();
    const view: ChainView = { house, round: null, bets: [], unixSeconds: await this.unixSeconds() };
    if (house === null) return view;
    if (!house.hasActiveRound) {
      view.round = await this.readRound(house.nextRoundId);
      return view;
    }
    view.round = await this.readRound(house.activeRoundId);
    view.bets = await this.readBets(house.activeRoundId);
    return view;
  }

  private async readAccount(address: string): Promise<Uint8Array | null> {
    const response = await this.rpc
      .getAccountInfo(address, { encoding: "base64", commitment: "confirmed" })
      .send();
    const value = unwrap<AccountData | null>(response);
    if (value === null || value === undefined) return null;
    return bytesOf(value.data[0]);
  }

  private async readHouse(): Promise<DecodedHouseBankroll | null> {
    const [address] = await deriveHouseBankroll();
    const data = await this.readAccount(address);
    if (data === null) return null;
    return decodeAccount("HouseBankroll", data) as DecodedHouseBankroll;
  }

  private async readRound(roundId: bigint): Promise<DecodedGameRound | null> {
    const [address] = await deriveGameRound(roundId);
    const data = await this.readAccount(address);
    if (data === null) return null;
    return decodeAccount("GameRound", data) as DecodedGameRound;
  }

  private async readBets(roundId: bigint): Promise<DecodedUserBet[]> {
    const response = await this.rpc
      .getProgramAccounts(this.programId, {
        encoding: "base64",
        commitment: "confirmed",
        filters: [roundIdFilter(roundId)],
      })
      .send();
    const accounts = Array.isArray(response)
      ? (response as ProgramAccount[])
      : unwrap<ProgramAccount[]>(response);
    return accounts.map((entry) =>
      decodeAccount("UserBet", bytesOf(entry.account.data[0])),
    ) as DecodedUserBet[];
  }

  private async unixSeconds(): Promise<number> {
    const response = await this.rpc.getAccountInfo(CLOCK_SYSVAR, { encoding: "base64" }).send();
    const value = unwrap<AccountData | null>(response);
    if (value !== null && value !== undefined) {
      const seconds = readUnixSeconds(bytesOf(value.data[0]));
      if (seconds !== null) return seconds;
    }
    return Math.floor(Date.now() / 1000);
  }
}

export function createChainStateReader(rpcUrl: string): ChainStateReader {
  return new ChainStateReader(
    createSolanaRpc(rpcUrl as `http://${string}`) as unknown as ChainRpcPort,
  );
}
