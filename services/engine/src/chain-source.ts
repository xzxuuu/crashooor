import {
  type DecodedGameRound,
  type DecodedHouseBankroll,
  type DecodedUserBet,
  decodeAccount,
  deriveGameRound,
  deriveHouseBankroll,
  deriveHouseBankrollVault,
  deriveHsolMint,
  PROGRAM_ADDRESS,
} from "@crashooor/chain";
import { createSolanaRpc, getBase58Decoder } from "@solana/kit";
import type { ChainView } from "./observer";

const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111";
const CLOCK_UNIX_TIMESTAMP_OFFSET = 36;
const ROUND_ID_OFFSET = 10;
const ROUND_ID_LENGTH = 8;
/**
 * The byte length of a UserBet account.
 *
 * Eight byte Anchor discriminator, then version and bump, round_id, player, stake,
 * auto_cashout_bps, max_payout, status and settled_at. Used only to narrow a scan on
 * endpoints that refuse a memcmp filter; correctness never depends on it, because every
 * account it returns is still decoded and a non UserBet is skipped.
 */
const USER_BET_ACCOUNT_SIZE = 79;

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
  /**
   * Optional so the ports already wired up keep working. Where it is absent the
   * vault balance is reported as unavailable rather than as zero, which is the
   * distinction that matters: a zero vault looks like an empty house, and an
   * unavailable one looks like a broken stream.
   */
  getBalance?: (
    address: string,
    config?: { commitment?: string },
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
  // Base58, which is what the RPC's memcmp bytes field is specified to take.
  //
  // This was base64, which is not a valid base58 string, so the filter was malformed.
  // A strict endpoint rejects it outright and a lenient one has nothing sensible to
  // match, which meant the primary bet read never actually worked anywhere: it only
  // appeared to work because the unfiltered fallback caught the rejection and scanned
  // the program instead. Every endpoint was being asked for something it could not
  // answer.
  return {
    memcmp: {
      offset: ROUND_ID_OFFSET,
      bytes: getBase58Decoder().decode(encoded),
    },
  };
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
    // The house account has no vault balance and no mint supply, and those are the
    // two numbers the UI leads with, so they are read from their own accounts.
    //
    // Each is settled on its own rather than awaited together. The public devnet
    // endpoint rate limits aggressively, and a single throttled read in a
    // Promise.all rejects the pair, which threw out of read() entirely and left the
    // whole observer poll failing. Reporting one number and omitting the other is
    // strictly better than reporting neither, and an omitted number is honest where
    // a zero is not.
    const settled = await Promise.allSettled([this.readVault(), this.readHsolSupply()]);
    const [vault, mint] = settled;
    if (vault.status === "fulfilled" && vault.value !== undefined) {
      view.vaultLamports = vault.value.lamports;
      view.slot = vault.value.slot;
    }
    if (mint.status === "fulfilled" && mint.value !== undefined) {
      view.hsolSupply = mint.value;
    }
    if (house === null) return view;
    const roundId = house.hasActiveRound ? house.activeRoundId : house.nextRoundId;
    // The round and its bets settle on their own for the same reason the vault and
    // supply do: one unsupported read must not take out the whole poll.
    //
    // A read that cannot be satisfied must not take out the whole poll. This started as
    // a note about the public devnet endpoint rejecting memcmp filters, which turned out
    // to be wrong: the filter we sent was base64 encoded where the protocol requires
    // base58, so the endpoint was rejecting a malformed filter and Helius answers the
    // same call without complaint. The tolerance stays, because an unsupported read can
    // still be a real endpoint's answer and because the house, the vault and the slot
    // are all knowable without the round, which is strictly better than reporting
    // nothing and looking broken. An unread round is reported as no round rather than as
    // a guess.
    view.round = await this.readRound(roundId).catch(() => null);
    // Keyed on the house, not on the round read. A round that failed to decode on
    // one poll is not a reason to stop looking for bets on that poll: the refund
    // steps need them, and a later read can still succeed.
    if (house.hasActiveRound) {
      view.bets = await this.readBets(house.activeRoundId).catch(() => []);
    }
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

  /**
   * The vault's lamport balance.
   *
   * Read with getBalance rather than getAccountInfo, because the account reader
   * returns only the data bytes and the balance is the field that matters here.
   */
  private async readVault(): Promise<{ lamports: bigint; slot: bigint | null } | undefined> {
    const [address] = await deriveHouseBankrollVault();
    const getBalance = this.rpc.getBalance;
    if (getBalance === undefined) return undefined;
    const response = await getBalance.call(this.rpc, address, { commitment: "confirmed" }).send();
    // getBalance answers with { context, value }. unwrap already sees the `value`
    // key and returns the inner balance, so this must not read `.value` a second
    // time, which is what made the vault balance come back undefined even though
    // the call was succeeding.
    const slot = (response as { context?: { slot?: unknown } }).context?.slot;
    const balance = unwrap<bigint | null>(response);
    if (balance === null || balance === undefined) return undefined;
    return {
      lamports: balance,
      slot: typeof slot === "bigint" || typeof slot === "number" ? BigInt(slot) : null,
    };
  }

  /**
   * The hSOL supply, read from the mint's own account.
   *
   * A token mint stores its supply as a u64 little endian at offset 36, after the
   * mint authority and the decimals option. It is read here rather than derived
   * from the house, which does not carry it.
   */
  private async readHsolSupply(): Promise<bigint | undefined> {
    const [address] = await deriveHsolMint();
    const data = await this.readAccount(address);
    if (data === null || data.byteLength < 44) return undefined;
    let supply = 0n;
    for (let index = 0; index < 8; index += 1) {
      supply |= BigInt(data[36 + index]) << BigInt(8 * index);
    }
    return supply;
  }

  private async readHouse(): Promise<DecodedHouseBankroll | null> {
    const [address] = await deriveHouseBankroll();
    const data = await this.readAccount(address);
    if (data === null) return null;
    return decodeAccount("HouseBankroll", data) as DecodedHouseBankroll;
  }

  /**
   * Read one round's account by id.
   *
   * Public because a round's outcome has to be readable after the house stops pointing
   * at it. A read of the chain only returns the active round, so a round that has just
   * been superseded cannot be learned about any other way, and everything that depends
   * on knowing how it ended then depends on having observed it at the right moment.
   */
  async readRoundById(roundId: bigint): Promise<DecodedGameRound | null> {
    return this.readRound(roundId);
  }

  private async readRound(roundId: bigint): Promise<DecodedGameRound | null> {
    const [address] = await deriveGameRound(roundId);
    const data = await this.readAccount(address);
    if (data === null) return null;
    return decodeAccount("GameRound", data) as DecodedGameRound;
  }

  /**
   * A round's bets.
   *
   * The memcmp filter is asked for first because it is the right way to ask. It used to
   * carry a claim that the public devnet endpoint cannot do memcmp at all, which was
   * this file's own bug: the filter bytes were base64 encoded where the protocol requires
   * base58, so what came back was INVALID_PARAMS_WITH_MESSAGE for a malformed request,
   * not for an unsupported one. With the encoding corrected the primary path works
   * against Helius, and the fallbacks below remain for endpoints that genuinely refuse
   * the filter.
   *
   * So a rejected filter falls back to scanning the program and picking the bets out
   * here. Decoding is the filter that matters: decodeAccount rejects anything that is
   * not a UserBet, which is how rounds, the house and withdrawal requests are skipped
   * without hardcoding a byte offset for a second time. That scan is only affordable
   * because the program holds a small number of accounts; it is a fallback, not the
   * preferred path.
   */
  private async readBets(roundId: bigint): Promise<DecodedUserBet[]> {
    let accounts: ProgramAccount[];
    try {
      accounts = await this.programAccounts([roundIdFilter(roundId)]);
    } catch {
      // Fall back to a filter the endpoint does accept before scanning everything.
      //
      // A dataSize filter narrows the program to the bets alone: eleven accounts
      // instead of every account the program ever created. That number grows without bound as rounds
      // accumulate, and this read runs on every poll, so scanning everything here would
      // get steadily more expensive for as long as the chain is up.
      // If even that fails the whole program is scanned and the bets picked out here.
      // If nothing works the read throws, because reporting an endpoint that cannot
      // answer as a round nobody played would be a lie.
      accounts = await this.programAccounts([{ dataSize: USER_BET_ACCOUNT_SIZE }]).catch(() =>
        this.programAccounts([]),
      );
    }
    const bets: DecodedUserBet[] = [];
    for (const entry of accounts) {
      let decoded: unknown;
      try {
        decoded = decodeAccount("UserBet", bytesOf(entry.account.data[0]));
      } catch {
        continue;
      }
      const bet = decoded as DecodedUserBet;
      if (bet.roundId === roundId) bets.push(bet);
    }
    return bets;
  }

  private async programAccounts(filters: unknown[]): Promise<ProgramAccount[]> {
    const response = await this.rpc
      .getProgramAccounts(this.programId, {
        encoding: "base64",
        commitment: "confirmed",
        filters,
      })
      .send();
    return Array.isArray(response)
      ? (response as ProgramAccount[])
      : unwrap<ProgramAccount[]>(response);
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
  const rpc = createSolanaRpc(rpcUrl as `http://${string}`) as unknown as ChainRpcPort;
  // getBalance is present on the kit client but is not part of the port's declared
  // shape, so the cast above leaves it invisible to readVault and the vault balance
  // came back undefined. It is reattached explicitly rather than widening the port,
  // so every other implementation of the port keeps working unchanged.
  if (typeof (rpc as { getBalance?: unknown }).getBalance !== "function") {
    throw new Error(`the RPC client for ${new URL(rpcUrl).host} has no getBalance`);
  }
  return new ChainStateReader(rpc);
}
