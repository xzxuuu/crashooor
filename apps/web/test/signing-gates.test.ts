import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import type { Mint } from "@solana-program/token";
import { connectedWalletChain } from "@/hooks/useTransactionAction";
import { isReadOnlyStream } from "@/lib/safety";
import { assertHsolMint } from "@/lib/solana/chain-reads";

const HOUSE = "85hbQ7JJ9PdujNLNSZKVkSizAaSVjHhd5SbHhckaZvf9" as Address;
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address;
const STRANGER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" as Address;

function mintAccount(overrides: Partial<Mint>, owner: Address = TOKEN_PROGRAM) {
  const data: Mint = {
    mintAuthority: { __option: "Some", value: HOUSE },
    supply: 16_970_000_000n,
    decimals: 9,
    isInitialized: true,
    freezeAuthority: { __option: "None" },
    ...overrides,
  } as Mint;
  return { programAddress: owner, data };
}

describe("hSOL mint validation", () => {
  test("accepts a token program owned mint the house controls", () => {
    expect(() => assertHsolMint(mintAccount({}), HOUSE)).not.toThrow();
  });

  test("rejects a mint our program owns, which is the regression that broke every read", () => {
    // An SPL mint is owned by the token program, never by the program that controls
    // it. Requiring our own program id here rejected the one correct mint on devnet
    // and made every balance read fail.
    expect(() => assertHsolMint(mintAccount({}, HOUSE as Address), HOUSE)).toThrow(
      "not owned by the SPL token program",
    );
  });

  test("rejects a mint authority that is not the house", () => {
    expect(() =>
      assertHsolMint(mintAccount({ mintAuthority: { __option: "Some", value: STRANGER } }), HOUSE),
    ).toThrow("mint authority is not the house account");
  });

  test("rejects a renounced mint authority, which would break the program", () => {
    expect(() =>
      assertHsolMint(mintAccount({ mintAuthority: { __option: "None" } } as Partial<Mint>), HOUSE),
    ).toThrow("mint authority is not the house account");
  });

  test("rejects a freeze authority, because holders could be locked out", () => {
    expect(() =>
      assertHsolMint(
        mintAccount({ freezeAuthority: { __option: "Some", value: STRANGER } } as Partial<Mint>),
        HOUSE,
      ),
    ).toThrow("freeze authority");
  });

  test("rejects decimals other than nine, which would break the lamport ratio", () => {
    expect(() => assertHsolMint(mintAccount({ decimals: 6 }), HOUSE)).toThrow("decimals are not 9");
  });

  test("rejects an uninitialized mint", () => {
    expect(() => assertHsolMint(mintAccount({ isInitialized: false }), HOUSE)).toThrow(
      "not initialized",
    );
  });
});

describe("connected wallet chain", () => {
  // useWallet's context value carries no top level chain, and its `wallet` field only
  // holds `adapter` and `readyState`. Both shallower reads return undefined, which left
  // the chain unreadable and silently disabled every signed control while the stream
  // was live and healthy.
  function context(overrides: Record<string, unknown> = {}) {
    return {
      autoConnect: () => {},
      connect: () => {},
      connected: true,
      connecting: false,
      disconnect: () => {},
      disconnecting: false,
      publicKey: null,
      select: () => {},
      sendTransaction: () => {},
      signAllTransactions: () => {},
      signIn: () => {},
      signMessage: () => {},
      signTransaction: () => {},
      wallet: { adapter: { chain: "solana:devnet" }, readyState: "Installed" },
      wallets: [],
      ...overrides,
    };
  }

  test("reads the chain off the adapter reached through the context", () => {
    expect(connectedWalletChain(context() as never)).toBe("solana:devnet");
  });

  test("prefers a direct chain when one is present", () => {
    const withDirect = context({ chain: "solana:mainnet" });
    expect(connectedWalletChain(withDirect as never)).toBe("solana:mainnet");
  });

  test("treats a missing chain as no match rather than a wildcard", () => {
    // Failing closed is the point: this decides whether a signature may be sent, and
    // an unknown network is not evidence of a matching one.
    const chainless = context({ wallet: { adapter: {}, readyState: "Installed" } });
    expect(connectedWalletChain(chainless as never)).toBeNull();
  });

  test("treats an empty chain as no match", () => {
    const empty = context({ wallet: { adapter: { chain: "" }, readyState: "Installed" } });
    expect(connectedWalletChain(empty as never)).toBeNull();
  });
});

describe("signing gate on a live stream", () => {
  test("a real stream id leaves the app writable", () => {
    expect(isReadOnlyStream("live", "cc236321-67dc-44f0-ad65-a5ad4bf309ad")).toBe(false);
  });

  test("the demo and null stream ids stay read only", () => {
    expect(isReadOnlyStream("live", "demo-stream")).toBe(true);
    expect(isReadOnlyStream("live", null)).toBe(true);
  });

  test("a real stream id still fails closed when the socket is not live", () => {
    expect(isReadOnlyStream("reconnecting", "cc236321-67dc-44f0-ad65-a5ad4bf309ad")).toBe(true);
  });
});
