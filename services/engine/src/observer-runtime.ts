import { type ChainStateReader, createChainStateReader } from "./chain-source";
import {
  type ChainView,
  createSeedCandidateSource,
  EngineChainObserver,
  type SeedCandidate,
} from "./observer";
import { ChainReconciler, type ReconcilerRuntime } from "./reconciler";
import { createRelayIntake, createRelayJobReader } from "./relay-client";
import { SeedFileReader } from "./seed-reader";

type EngineEnvironment = Record<string, string | undefined>;

function required(env: EngineEnvironment, key: string): string {
  const value = env[key];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${key} is required to observe the chain`);
  }
  return value.trim();
}

function optionalNumber(env: EngineEnvironment, key: string): number | undefined {
  const value = env[key];
  if (value === undefined || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${key} must be a positive number`);
  }
  return parsed;
}

export type ObserverRuntime = {
  observer: EngineChainObserver;
  reconciler: ChainReconciler | null;
  stop: () => Promise<void>;
  /**
   * Hands the last chain read to the realtime stream.
   *
   * The observer reads the chain and plans relay steps, but before this existed
   * nothing carried the state it read to the broadcaster. Every snapshot was
   * served with a zero bankroll and a null slot, the web app saw a stream that was
   * never live, and every signed control stayed disabled. The server sets this to
   * the runtime's publisher once it has one, so the wiring lives in one place.
   */
  publish: (view: ChainView) => void;
  /**
   * Replaces the publisher, and replays the last read to it immediately.
   *
   * A read has usually already happened by the time the server attaches, so
   * without the replay that read would never reach the stream and the UI would sit
   * on a zero bankroll until the next poll.
   */
  onPublisher: (fn: (view: ChainView) => void) => void;
};

/**
 * Assembles the chain observer from the environment: an RPC reader, a seed
 * source rooted at the manifest, and an intake that pushes intents into the
 * relayer's durable queue. The latest chain view is reused for seed
 * selection so a poll costs one round of account reads.
 */
/** The house cursor, pulled back out of a reported batch context. */
function cursorFrom(batch: string | null): string | null {
  if (batch === null) return null;
  return /cursor is at index (\d+)/.exec(batch)?.[1] ?? null;
}

export async function createObserverRuntimeFromEnv(
  env: EngineEnvironment = Bun.env,
  runtime: ReconcilerRuntime | null = null,
): Promise<ObserverRuntime> {
  const rpcUrl = required(env, "ENGINE_RPC_URL");
  const relayerUrl = required(env, "RELAYER_URL");
  const seedDirectory = required(env, "ENGINE_SEED_DIRECTORY");
  const bettingDurationSeconds = BigInt(required(env, "ENGINE_BETTING_DURATION_SECONDS"));
  if (bettingDurationSeconds <= 0n) {
    throw new Error("ENGINE_BETTING_DURATION_SECONDS must be positive");
  }
  const reader: ChainStateReader = createChainStateReader(rpcUrl);
  const manifest = await SeedFileReader.open(seedDirectory);
  const seedFor = createSeedCandidateSource({
    readCommitment: (index) => manifest.readCommitment(index),
    readSeed: (index) => manifest.readSeed(index),
    readProof: (index) => manifest.readProof(index),
    readRoot: async () => new Uint8Array(Buffer.from(manifest.manifest.root, "hex")),
    leafCount: BigInt(manifest.manifest.leaf_count),
    depth: manifest.manifest.depth,
    startIndex: BigInt(manifest.manifest.start_index),
    bettingDurationSeconds,
  });
  const relayOptions = {
    baseUrl: relayerUrl,
    adminToken: env.RELAYER_ADMIN_TOKEN,
  };
  const intake = createRelayIntake(relayOptions);
  const readJob = createRelayJobReader(relayOptions);
  let latest: ChainView | null = null;
  let latestCandidate: SeedCandidate | null = null;
  const read = async (): Promise<ChainView> => {
    latest = await reader.read();
    return latest;
  };
  const seed = async (): Promise<SeedCandidate | null> => {
    const view = await read();
    latestCandidate = await seedFor(view.house, view.round);
    return latestCandidate;
  };
  const reconciler =
    runtime === null
      ? null
      : new ChainReconciler({
          runtime,
          read,
          finalizationEvidence: async (roundId) => {
            const job = await readJob(`finalize_round:${roundId}`);
            // Any absent signature, not just an explicit null. A job row that has
            // never recorded one carries undefined, which sailed past the null check
            // and produced an observation with no signature, and the consumer then
            // threw on observation.signature.length once per poll.
            if (job === null || typeof job.signature !== "string" || job.signature.length === 0) {
              return null;
            }
            if (job.status !== "finalized" && job.confirmationStatus !== "finalized") {
              return null;
            }
            return {
              roundId,
              instruction: "finalize_round",
              status: "finalized",
              signature: job.signature,
            };
          },
          readRoundById: (roundId) => reader.readRoundById(roundId),
          seed: (commitment) => {
            const candidate = latestCandidate;
            if (candidate === null) return null;
            return Buffer.from(candidate.commitment).equals(Buffer.from(commitment))
              ? candidate.preimage
              : null;
          },
        });
  let publisher: (view: ChainView) => void = () => undefined;
  const observer = new EngineChainObserver({
    read,
    enqueue: intake,
    // Without this the observer's error handler is a no-op, and because the view is
    // published after the read, a failing read means the stream silently stops
    // updating: no error, no stale marker, just a frozen snapshot that still looks
    // live. A rate limited endpoint produces exactly this.
    onError: (error: unknown) => {
      console.warn(
        `[engine] the chain observer poll failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    },
    pollIntervalMs: optionalNumber(env, "ENGINE_OBSERVER_POLL_MS"),
    seed,
    onBlocked: (blocked) => {
      // Printed rather than only recorded, because the operator running the local
      // stack has no other way to learn that the engine is refusing to act. The
      // observer keeps reporting itself healthy in this state.
      for (const entry of blocked) {
        console.warn(
          `[engine] cannot ${entry.step}${entry.roundId === null ? "" : ` round ${entry.roundId}`}: ${entry.reason}`,
        );
        // A spent or misaligned batch is an operator task, not a fault, and the
        // numbers alone do not say what to do about it. The seed file also has to
        // cover the house's cursor, because initialize_seed_batch refuses any start
        // index other than the cursor, and the file is read once at startup, so the
        // engine has to be restarted to pick a new one up.
        const cursor = cursorFrom(entry.batch);
        if (cursor !== null && entry.reason.includes("seed batch starts at")) {
          console.warn(
            `[engine] the committed seed batch no longer reaches the house cursor at ${cursor}. ` +
              `Regenerate one for that cursor and restart the stack:\n` +
              `[engine]   bun run scripts/generate-seeds.ts --output ${seedDirectory} --count 64 --dev --start-index ${cursor} --random-master-seed`,
          );
        }
      }
    },
    publish: (view) => publisher(view),
  });
  return {
    observer,
    reconciler,
    stop: () => observer.stop(),
    publish: (view) => publisher(view),
    onPublisher: (fn) => {
      publisher = fn;
      // A read may already have happened before the server attached, and that read
      // would never be published. Replay the last one so the stream is current
      // immediately rather than only after the next poll.
      if (latest !== null) fn(latest);
    },
  };
}
