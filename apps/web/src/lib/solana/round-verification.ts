import { type DecodedGameRound, deriveGameRound } from "@crashooor/chain";
import { type ClusterUrl, createSolanaRpc } from "@solana/kit";
import { readRound } from "@/lib/solana/chain-reads";

export type RoundTransactionMetadata = {
  signature: string;
  slot: bigint;
  kind: "commit" | "reveal" | "other";
  blockTime: number | null;
  /**
   * Set when the transaction could not be fetched, most often because the public
   * RPC rate limited the read. It is reported rather than dropped, because a
   * silently shorter list is indistinguishable from a round that did fewer things,
   * and a user checking whether the house revealed a seed is exactly the person
   * who must not be shown a confident list that is missing entries.
   */
  unreadable: string | null;
};

export type RoundVerificationRead = {
  round: DecodedGameRound;
  accountSlot: bigint;
  rootSource: "on_chain_game_round";
  commitTransaction: RoundTransactionMetadata | null;
  revealTransaction: RoundTransactionMetadata | null;
  latestTransaction: RoundTransactionMetadata | null;
};

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null ? (value as JsonRecord) : null;
}

function signatureEntries(
  value: unknown,
): Array<{ signature: string; slot: bigint; err: unknown }> {
  // The kit returns a bare array for this method, not a `{ value }` envelope, and
  // reading only `.value` silently produced an empty list. Every round the app was
  // asked to verify therefore reported no evidence at all: no commit transaction,
  // no reveal, nothing. It looked like the house had never acted, which is the
  // worst possible answer for the one screen whose job is to prove the house did
  // act. Both shapes are accepted because the RPC layer has returned each of them
  // across versions.
  const root = record(value);
  const list = Array.isArray(value) ? value : Array.isArray(root?.value) ? root.value : [];
  return list.flatMap((entry: unknown) => {
    const item = record(entry);
    if (!item || typeof item.signature !== "string") return [];
    const slot = item.slot;
    if (typeof slot !== "bigint" && typeof slot !== "number") return [];
    return [{ signature: item.signature, slot: BigInt(slot), err: item.err ?? null }];
  });
}

function blockTime(value: unknown): number | null {
  const root = record(value);
  if (!root || typeof root.blockTime !== "number" || !Number.isSafeInteger(root.blockTime)) {
    return null;
  }
  return root.blockTime;
}

function transactionKind(value: unknown): "commit" | "reveal" | "other" {
  const serialized = JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? item.toString() : item,
  );
  if (/GameRoundCommitted|CommitGameRound|commit_game_round/.test(serialized)) return "commit";
  if (/GameRoundFinalized|FinalizeRound|finalize_round/.test(serialized)) return "reveal";
  return "other";
}

async function findTransactions(
  rpc: ReturnType<typeof createSolanaRpc>,
  address: Parameters<typeof rpc.getSignaturesForAddress>[0],
  signal?: AbortSignal,
): Promise<RoundTransactionMetadata[]> {
  const response: unknown = await rpc
    .getSignaturesForAddress(address, { limit: 25 })
    .send(signal ? { abortSignal: signal } : undefined);
  const signatures = signatureEntries(response);
  const results: RoundTransactionMetadata[] = [];
  for (const entry of signatures.slice(0, 20)) {
    if (entry.err !== null && entry.err !== undefined) continue;
    let transaction: unknown;
    try {
      transaction = await rpc
        .getTransaction(entry.signature as never, {
          commitment: "finalized",
          encoding: "json",
          maxSupportedTransactionVersion: 1,
        })
        .send(signal ? { abortSignal: signal } : undefined);
    } catch (error) {
      // Kept in the list, flagged, rather than skipped. The old behaviour dropped
      // it, so a throttled read shortened the history without saying so.
      results.push({
        signature: entry.signature,
        slot: entry.slot,
        kind: "other",
        blockTime: null,
        unreadable: error instanceof Error ? error.message : "unable to read this transaction",
      });
      continue;
    }
    if (transaction === null || transaction === undefined) {
      results.push({
        signature: entry.signature,
        slot: entry.slot,
        kind: "other",
        blockTime: null,
        unreadable: "transaction not returned by the RPC",
      });
      continue;
    }
    results.push({
      signature: entry.signature,
      slot: entry.slot,
      kind: transactionKind(transaction),
      blockTime: blockTime(transaction),
      unreadable: null,
    });
  }
  return results;
}

export async function readRoundVerification(
  rpcUrl: string,
  roundId: bigint,
  signal?: AbortSignal,
): Promise<RoundVerificationRead> {
  const rpc = createSolanaRpc(rpcUrl as ClusterUrl);
  const [round, accountSlot, pda] = await Promise.all([
    readRound(rpcUrl, roundId, signal),
    rpc.getSlot({ commitment: "finalized" }).send(signal ? { abortSignal: signal } : undefined),
    deriveGameRound(roundId),
  ]);
  if (!round) throw new Error("GameRound account was not found");
  const transactions = await findTransactions(rpc, pda[0], signal);
  return {
    round,
    accountSlot: BigInt(accountSlot),
    rootSource: "on_chain_game_round",
    commitTransaction: transactions.find((entry) => entry.kind === "commit") ?? null,
    revealTransaction: transactions.find((entry) => entry.kind === "reveal") ?? null,
    latestTransaction: transactions[0] ?? null,
  };
}
