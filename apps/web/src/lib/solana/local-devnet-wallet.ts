"use client";

import {
  EventEmitter,
  isVersionedTransaction,
  type TransactionOrVersionedTransaction,
  type WalletAdapter,
  WalletReadyState,
} from "@solana/wallet-adapter-base";
import type { Connection, PublicKey, SendOptions, TransactionSignature } from "@solana/web3.js";
/**
 * A wallet adapter that holds a devnet secret key in the page and signs with it.
 *
 * The app offers Phantom and Solflare only, so exercising a real deposit or bet in
 * a browser needs an extension and a wallet holding a real balance. This adapter
 * signs in-page, which drives the same sign and send path an extension would,
 * minus the popup, so the whole flow can be exercised on a throwaway key.
 *
 * Deliberately limited:
 *
 *   - The key only reaches the page when a devnet key is configured on the server.
 *     With nothing configured the adapter is not registered at all, so a deployment
 *     that never asked for it cannot have it.
 *   - The route refuses to serve a key when the selected cluster is mainnet-beta.
 *     A private key in page memory is only ever acceptable on a dev cluster, and
 *     that check is at the only place a key can be read out.
 *   - It loads a burner from `runtime/`, never the ops wallet.
 */
import { Keypair } from "@solana/web3.js";

/**
 * This adapter's own version set, which the generic above is resolved against.
 * The members are numeric, not strings: web3.js types TransactionVersion as
 * 'legacy' | 0 | 1, so the "0.1" the published adapters' docs show is not
 * assignable and silently widens to a set of nothing.
 */
type Versions = ReadonlySet<"legacy" | 0 | 1>;

const NAME = "Local devnet keypair";

/**
 * WalletName is a phantom brand: `T & { __brand__: 'WalletName' }` with no runtime
 * constructor, so a plain string cannot be assigned to it. The cast is the whole
 * point of the brand and is safe, and it is done once here rather than at every
 * registration site.
 */
const WALLET_NAME = NAME as unknown as WalletAdapter<typeof NAME>["name"];

type DevnetKey = { cluster: string; secretKey: number[] };

export class LocalDevnetWalletAdapter extends EventEmitter {
  // Not declared as `implements WalletAdapter`: eventemitter3's own generic and
  // the adapter's event map differ in a way that makes the implements clause
  // unsatisfiable even though every method matches. The provider accepts the
  // class structurally, and the shape is what it uses.
  readonly name = WALLET_NAME;
  readonly url = "https://crashooor.local/devnet-keypair";
  readonly icon = "";
  supportedTransactionVersions: Versions = new Set<"legacy" | 0>(["legacy", 0]);

  readyState: WalletReadyState = WalletReadyState.Installed;

  /**
   * The Wallet Standard chain id, which is how the app decides a wallet is on the
   * network it is pointed at. Without it every user-signed control stays disabled
   * with no explanation, because the check is `wallet.chain === config.walletChain`
   * and a missing chain is simply not a match.
   *
   * It is taken from what the server said it was serving rather than assumed, so
   * this cannot claim devnet while the route is refusing for mainnet. If the key
   * route was never consulted the adapter stays disconnected and the chain is
   * null, which fails the same check rather than passing it wrongly.
   */
  chain: string | null = null;
  publicKey: PublicKey | null = null;
  connecting = false;
  connected = false;

  #keypair: Keypair | null = null;

  async autoConnect(): Promise<void> {
    // autoConnect must not prompt. The app enables it, and silently attempting a
    // connection on every load would either fail noisily or appear to connect
    // without the user choosing to, so this is deliberately a no-op.
  }

  async connect(): Promise<void> {
    this.connecting = true;
    try {
      const response = await fetch("/api/devnet-key", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`no devnet key is configured (route returned ${response.status})`);
      }
      const key = (await response.json()) as DevnetKey;
      this.chain = `solana:${key.cluster}`;
      this.#keypair = Keypair.fromSecretKey(Uint8Array.from(key.secretKey));
      this.publicKey = this.#keypair.publicKey;
      this.connected = true;
      this.emit("connect", this.publicKey);
    } catch (error) {
      this.emit("error", error as Error);
      throw error;
    } finally {
      this.connecting = false;
    }
  }

  async disconnect(): Promise<void> {
    this.#keypair = null;
    this.publicKey = null;
    this.chain = null;
    this.connected = false;
    this.emit("disconnect");
  }

  async signTransaction<T extends TransactionOrVersionedTransaction<Versions>>(
    transaction: T,
  ): Promise<T> {
    signWith(transaction, this.#requireKey());
    return transaction;
  }

  async signAllTransactions<T extends TransactionOrVersionedTransaction<Versions>>(
    transactions: T[],
  ): Promise<T[]> {
    const key = this.#requireKey();
    for (const transaction of transactions) signWith(transaction, key);
    return transactions;
  }

  async sendTransaction(
    transaction: TransactionOrVersionedTransaction<Versions>,
    connection: Connection,
    options?: SendOptions,
  ): Promise<TransactionSignature> {
    const signed = await this.signTransaction(transaction);
    return connection.sendRawTransaction(signed.serialize(), options);
  }

  #requireKey(): Keypair {
    if (this.#keypair === null) {
      throw new Error("the local devnet wallet is not connected");
    }
    return this.#keypair;
  }
}

/**
 * `Transaction.sign` takes a single Signer and `VersionedTransaction.sign` takes
 * an array, and the two are unioned in the adapter's own types. Signing the wrong
 * shape would throw at the boundary between this file and web3.js, which is a
 * worse place to find it than here, so the kind is checked and both are handled.
 */
function signWith(transaction: TransactionOrVersionedTransaction<Versions>, key: Keypair): void {
  if (isVersionedTransaction(transaction)) {
    transaction.sign([key]);
  } else {
    transaction.sign(key);
  }
}

/** The wallet-adapter-react providers take the class, not an instance. */
export const LocalDevnetWalletAdapterConstructor = LocalDevnetWalletAdapter;
