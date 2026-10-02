import { afterAll, describe, expect, test } from "bun:test";
import { LocalDevnetWalletAdapter } from "../src/lib/solana/local-devnet-wallet";

/**
 * The local devnet burner is how every user-signed action in this app is exercised, so
 * being unable to connect is not a small problem.
 *
 * The dead end these pin: autoConnect was a deliberate no-op, so after a reload the
 * provider restored the burner as the selected wallet without connecting it. Selecting
 * an already-selected wallet does nothing, so the dialog's option silently failed, the
 * header kept offering to connect, and every signed action stayed disabled with no
 * error anywhere. The only way out was to clear local storage, which no user would
 * think to do.
 */
const SELECTION_KEY = "crashooor:wallet";
const ADAPTER_NAME = "Local devnet keypair";

// The stub replaces a global, so it is restored afterwards. Leaving a partial window
// behind breaks any later test that starts the realtime client, which expects the real
// one's event target methods.
const originalWindow = (globalThis as { window?: unknown }).window;
const originalFetch = globalThis.fetch;

afterAll(() => {
  (globalThis as { window?: unknown }).window = originalWindow;
  globalThis.fetch = originalFetch;
});

function stubStorage(): void {
  const values = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    },
    // Present so a stray caller expecting an event target still works while the stub is
    // installed.
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

function stubKeyRoute(status = 200): () => void {
  const original = originalFetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input).includes("/api/devnet-key")) {
      if (status !== 200) return new Response("nope", { status });
      // A throwaway keypair. Connecting must not depend on the real burner's secret, and
      // these tests never sign or send anything. It has to be a real keypair rather than
      // a byte array, because fromSecretKey verifies that the trailing public key
      // matches the seed and rejects anything else.
      const { Keypair } = await import("@solana/web3.js");
      const kp = Keypair.generate();
      return new Response(
        JSON.stringify({
          cluster: "devnet",
          secretKey: Array.from(kp.secretKey),
          name: ADAPTER_NAME,
        }),
        { status: 200 },
      );
    }
    return original(input as never);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

describe("LocalDevnetWalletAdapter autoConnect", () => {
  test("connects once the user has already chosen this wallet", async () => {
    stubStorage();
    window.localStorage.setItem(SELECTION_KEY, JSON.stringify(ADAPTER_NAME));
    const restore = stubKeyRoute();

    const adapter = new LocalDevnetWalletAdapter();
    expect(adapter.connected).toBe(false);
    await adapter.autoConnect();

    expect(adapter.connected).toBe(true);
    // The stub serves a throwaway key, so only the shape of the address is checked here.
    expect(adapter.publicKey?.toBase58()).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    expect(adapter.chain).toBe("solana:devnet");
    restore();
  });

  test("does not connect when nothing has been chosen yet", async () => {
    stubStorage();
    const restore = stubKeyRoute();

    const adapter = new LocalDevnetWalletAdapter();
    await adapter.autoConnect();

    // The app must not pick a wallet for the user. Only a prior choice may reconnect.
    expect(adapter.connected).toBe(false);
    restore();
  });

  test("does not connect when a different wallet was chosen", async () => {
    stubStorage();
    window.localStorage.setItem(SELECTION_KEY, JSON.stringify("Phantom"));
    const restore = stubKeyRoute();

    const adapter = new LocalDevnetWalletAdapter();
    await adapter.autoConnect();

    expect(adapter.connected).toBe(false);
    restore();
  });

  test("a malformed stored selection is not trusted", async () => {
    stubStorage();
    window.localStorage.setItem(SELECTION_KEY, "{not json");
    const restore = stubKeyRoute();

    const adapter = new LocalDevnetWalletAdapter();
    await adapter.autoConnect();

    expect(adapter.connected).toBe(false);
    restore();
  });

  test("a failed automatic reconnect leaves the wallet usable", async () => {
    stubStorage();
    window.localStorage.setItem(SELECTION_KEY, JSON.stringify(ADAPTER_NAME));
    const restore = stubKeyRoute(503);

    const adapter = new LocalDevnetWalletAdapter();
    // Must not throw: a rejected autoConnect would break the page rather than leaving
    // the user with a working connect button.
    await adapter.autoConnect();

    expect(adapter.connected).toBe(false);
    expect(adapter.connecting).toBe(false);
    restore();
  });
});
