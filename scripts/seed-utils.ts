import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { finished } from "node:stream/promises";
import {
  CHAIN_DOMAIN,
  chainLeafHash,
  DEFAULT_SEED_COUNT,
  EMPTY_LEAF_HASH,
  firstSeed,
  fromHex,
  hashPair,
  MAX_MERKLE_DEPTH,
  merkleTreeInfo,
  nextSeed,
  OUTCOME_DOMAIN,
  PROGRAM_ID,
  seedCommitment,
  toHex,
} from "@crashooor/protocol";

export const SEED_FORMAT = "crash-seed-chain" as const;
export const SEED_VERSION = 1 as const;

export type SeedManifest = {
  format: typeof SEED_FORMAT;
  version: typeof SEED_VERSION;
  program_id: string;
  chain_domain_hex: string;
  outcome_domain_hex: string;
  leaf_count: number;
  depth: number;
  tree_size: number;
  root: string;
  start_index: number;
  end_index: number;
  leaf_hash: string;
  node_hash: string;
  padded_leaf_hash: string;
  generated_at: string;
};

export function argument(args: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const inline = args.find((value) => value.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

export function flag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

export function countArgument(args: string[], allowDev: boolean): number {
  const raw = argument(args, "count");
  const count = raw === undefined ? DEFAULT_SEED_COUNT : BigInt(raw);
  if (count <= 0n || count > 1n << BigInt(MAX_MERKLE_DEPTH)) {
    throw new Error("seed count must be between 1 and 2^24");
  }
  if (count !== DEFAULT_SEED_COUNT && !allowDev) {
    throw new Error("small seed counts require --dev");
  }
  if (count > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("seed count is not safe for this runtime");
  }
  return Number(count);
}

/**
 * The round index this batch is meant to be committed at.
 *
 * initialize_seed_batch refuses any start index other than the house's current
 * next_round_id, and next_round_id is only zero on a house that has never run a
 * round. A manifest that always claimed start_index 0 therefore described a batch
 * that could never be committed against a house that had already been used, which
 * left the engine unable to serve any round past the first on a live chain.
 */
export function startIndexArgument(args: string[]): number {
  const raw = argument(args, "start-index");
  if (raw === undefined) return 0;
  const value = BigInt(raw);
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("seed start index is out of range");
  }
  return Number(value);
}

/**
 * Resolves the output directory, refusing anything that would write outside the project.
 *
 * An absolute path is allowed when it lands inside the working directory, because that is
 * the form the engine prints when it tells an operator how to recover from an exhausted
 * seed batch. It used to be rejected outright, which made the engine's own instructions
 * impossible to follow: the message said
 *
 *   bun run scripts/generate-seeds.ts --output /abs/path/seed-data/batch-0 ...
 *
 * and the generator answered "unsafe seed output directory". An operator with a stuck
 * house, following the printed command exactly, got nothing but the same error again. The
 * containment guarantee is unchanged; only paths that really do escape the project are
 * still refused.
 */
export function outputArgument(args: string[], workingDirectory = process.cwd()): string {
  const output = argument(args, "output") ?? "seed-data/batch-0";
  if (output === "." || output === "/" || output.length === 0) {
    throw new Error("unsafe seed output directory");
  }
  const base = resolve(workingDirectory);
  const target = resolve(base, output);
  if (target !== base && !target.startsWith(base + sep)) {
    throw new Error("unsafe seed output directory");
  }
  return target;
}

export async function resolveMasterSeed(args: string[]): Promise<Uint8Array> {
  const hex =
    argument(args, "master-seed-hex") ??
    Bun.env.CRASHOOOR_MASTER_SEED_HEX ??
    Bun.env.MASTER_SEED_HEX;
  const file =
    argument(args, "master-seed-file") ??
    Bun.env.CRASHOOOR_MASTER_SEED_FILE ??
    Bun.env.MASTER_SEED_FILE;
  if (hex !== undefined) {
    const seed = fromHex(hex);
    if (seed.length !== 32) throw new Error("master seed must be 32 bytes");
    return seed;
  }
  if (file !== undefined) {
    const contents = await readFile(file);
    if (contents.length === 32) return new Uint8Array(contents);
    const seed = fromHex(contents.toString("utf8").trim());
    if (seed.length !== 32) throw new Error("master seed must be 32 bytes");
    return seed;
  }
  if (flag(args, "random-master-seed")) return new Uint8Array(randomBytes(32));
  throw new Error("provide --master-seed-hex, --master-seed-file, or --random-master-seed");
}

export function seedLevelPath(output: string, level: number): string {
  return join(output, "levels", `${level.toString().padStart(2, "0")}.bin`);
}

export async function prepareOutput(output: string): Promise<void> {
  await mkdir(output, { recursive: true, mode: 0o700 });
  await rm(join(output, "levels"), { recursive: true, force: true });
  await mkdir(join(output, "levels"), { recursive: true, mode: 0o700 });
}

export async function writeBuffer(stream: WriteStream, bytes: Uint8Array): Promise<void> {
  if (!stream.write(new Uint8Array(bytes))) {
    await once(stream, "drain");
  }
}

export async function closeStream(stream: WriteStream): Promise<void> {
  stream.end();
  await finished(stream, { cleanup: true });
}

export async function writeLeavesAndFirstLevel(
  output: string,
  masterSeed: Uint8Array,
  leafCount: number,
  treeSize: number,
  batchRecords = 2_048,
): Promise<void> {
  const leaves = createWriteStream(join(output, "leaves.bin"), { flags: "w", mode: 0o600 });
  const firstLevel = createWriteStream(seedLevelPath(output, 0), { flags: "w", mode: 0o600 });
  const seedBatch = new Uint8Array(batchRecords * 32);
  const hashBatch = new Uint8Array(batchRecords * 32);
  let seed = firstSeed(CHAIN_DOMAIN, masterSeed);
  let records = 0;
  try {
    for (let index = 0; index < leafCount; index += 1) {
      const offset = records * 32;
      seedBatch.set(seed, offset);
      hashBatch.set(chainLeafHash(seedCommitment(seedBatch.subarray(offset, offset + 32))), offset);
      records += 1;
      seed = nextSeed(CHAIN_DOMAIN, seed);
      if (records === batchRecords) {
        await writeBuffer(leaves, seedBatch);
        await writeBuffer(firstLevel, hashBatch);
        records = 0;
      }
    }
    if (records > 0) {
      await writeBuffer(leaves, seedBatch.subarray(0, records * 32));
      await writeBuffer(firstLevel, hashBatch.subarray(0, records * 32));
    }
    const padding = treeSize - leafCount;
    const paddingBatch = new Uint8Array(Math.min(2_048, Math.max(1, padding)) * 32);
    paddingBatch.fill(0);
    for (let offset = 0; offset < paddingBatch.length; offset += 32) {
      paddingBatch.set(EMPTY_LEAF_HASH, offset);
    }
    let remaining = padding;
    while (remaining > 0) {
      const recordsToWrite = Math.min(paddingBatch.length / 32, remaining);
      await writeBuffer(firstLevel, paddingBatch.subarray(0, recordsToWrite * 32));
      remaining -= recordsToWrite;
    }
  } finally {
    await Promise.allSettled([closeStream(leaves), closeStream(firstLevel)]);
  }
}

export async function buildNextLevel(output: string, level: number): Promise<void> {
  const inputStream = createReadStream(seedLevelPath(output, level));
  const outputStream = createWriteStream(seedLevelPath(output, level + 1), {
    flags: "w",
    mode: 0o600,
  });
  const outputBatch = new Uint8Array(2_048 * 32);
  const pending = new Uint8Array(64);
  let pendingLength = 0;
  let outputRecords = 0;
  try {
    for await (const chunk of inputStream) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBufferLike);
      let offset = 0;
      while (offset < bytes.length) {
        const take = Math.min(64 - pendingLength, bytes.length - offset);
        pending.set(bytes.subarray(offset, offset + take), pendingLength);
        pendingLength += take;
        offset += take;
        if (pendingLength === 64) {
          outputBatch.set(
            hashPair(pending.subarray(0, 32), pending.subarray(32)),
            outputRecords * 32,
          );
          outputRecords += 1;
          pendingLength = 0;
          if (outputRecords === outputBatch.length / 32) {
            await writeBuffer(outputStream, outputBatch);
            outputRecords = 0;
          }
        }
      }
    }
    if (pendingLength !== 0) throw new Error(`level ${level} has an incomplete node`);
    if (outputRecords > 0)
      await writeBuffer(outputStream, outputBatch.subarray(0, outputRecords * 32));
  } finally {
    await closeStream(outputStream);
  }
}

export async function rootFromOutput(output: string, depth: number): Promise<Uint8Array> {
  const root = new Uint8Array(await readFile(seedLevelPath(output, depth)));
  if (root.length !== 32) throw new Error("Merkle root file is not 32 bytes");
  return root;
}

export async function writeManifest(
  output: string,
  leafCount: number,
  depth: number,
  treeSize: number,
  root: Uint8Array,
  startIndex = 0,
  generatedAt = new Date().toISOString(),
): Promise<SeedManifest> {
  const manifest: SeedManifest = {
    format: SEED_FORMAT,
    version: SEED_VERSION,
    program_id: PROGRAM_ID,
    chain_domain_hex: toHex(CHAIN_DOMAIN),
    outcome_domain_hex: toHex(OUTCOME_DOMAIN),
    leaf_count: leafCount,
    depth,
    tree_size: treeSize,
    root: toHex(root),
    start_index: startIndex,
    end_index: startIndex + leafCount - 1,
    leaf_hash: "sha256(0x00||sha256(seed))",
    node_hash: "sha256(0x01||left||right)",
    padded_leaf_hash: toHex(EMPTY_LEAF_HASH),
    generated_at: generatedAt,
  };
  const temporary = join(output, "manifest.json.tmp");
  await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, join(output, "manifest.json"));
  return manifest;
}

export function treeDimensions(leafCount: number): { depth: number; treeSize: number } {
  const info = merkleTreeInfo(leafCount);
  return { depth: info.depth, treeSize: Number(info.treeSize) };
}
