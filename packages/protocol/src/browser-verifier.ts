import {
  BPS_DENOMINATOR,
  CHAIN_DOMAIN,
  INSTANT_CRASH_BPS,
  MAX_AUTO_CASHOUT_BPS,
  MAX_CRASH_BPS,
  MIN_AUTO_CASHOUT_BPS,
  OUTCOME_DOMAIN,
  Q,
} from "./constants";

const U64_MAX = 0xffff_ffff_ffff_ffffn;
const DECIMAL = /^(0|[1-9][0-9]*)$/;

export type BrowserOutcome = {
  seedHex: string;
  seedCommitmentHex: string;
  roundId: bigint;
  digestHex: string;
  outcomeU: bigint;
  instantThreshold: bigint;
  nonInstantOutcomeCount: bigint;
  instantCrash: boolean;
  crashBps: bigint;
  crashTimeMillis: bigint;
  targetBps: bigint | null;
  targetWins: boolean | null;
};

export type MerkleVerification = {
  verified: boolean;
  commitmentHex: string;
  leafHex: string;
  computedRootHex: string | null;
  pathBits: number;
  error: string | null;
};

function subtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Web Crypto SubtleCrypto is unavailable");
  return subtle;
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(value: string, expectedLength?: number): Uint8Array {
  const normalized = value.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]*$/.test(normalized) || normalized.length % 2 !== 0) {
    throw new Error("seed and hashes must be valid hexadecimal");
  }
  if (expectedLength !== undefined && normalized.length !== expectedLength * 2) {
    throw new Error(`expected ${expectedLength} bytes of hexadecimal data`);
  }
  const output = new Uint8Array(normalized.length / 2);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = Number.parseInt(normalized.slice(index * 2, index * 2 + 2), 16);
  }
  return output;
}

export function parseU64Decimal(value: string): bigint {
  const normalized = value.trim();
  if (!DECIMAL.test(normalized)) throw new Error("round ID must be an unsigned decimal integer");
  const parsed = BigInt(normalized);
  if (parsed > U64_MAX) throw new Error("round ID is outside u64");
  return parsed;
}

export function parseTargetBps(value: string | bigint | number): bigint {
  if (typeof value === "bigint") {
    if (value < BigInt(MIN_AUTO_CASHOUT_BPS) || value > BigInt(MAX_AUTO_CASHOUT_BPS)) {
      throw new Error("target is outside the supported range");
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value))
      throw new Error("target must be an integer or decimal string");
    return parseTargetBps(BigInt(value));
  }
  const normalized = value.trim();
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,4})?$/.test(normalized)) {
    throw new Error("target must be a multiplier with at most four decimal places");
  }
  const [whole, fraction = ""] = normalized.split(".");
  const bps = BigInt(whole) * BPS_DENOMINATOR + BigInt(fraction.padEnd(4, "0"));
  if (bps < BigInt(MIN_AUTO_CASHOUT_BPS) || bps > BigInt(MAX_AUTO_CASHOUT_BPS)) {
    throw new Error("target must be between 1.0000x and 99.9999x");
  }
  return bps;
}

export function readU64BE(bytes: Uint8Array, offset = 0): bigint {
  if (offset < 0 || offset + 8 > bytes.length) throw new Error("u64 read is out of bounds");
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value = (value << 8n) | BigInt(bytes[offset + index]);
  }
  return value;
}

export function u64LE(value: bigint | number): Uint8Array {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new Error("numeric u64 value must be a safe integer");
  }
  const normalized = typeof value === "bigint" ? value : BigInt(value);
  if (normalized < 0n || normalized > U64_MAX) throw new Error("value is outside u64");
  const output = new Uint8Array(8);
  let remaining = normalized;
  for (let index = 0; index < 8; index += 1) {
    output[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return output;
}

export async function sha256Browser(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await subtleCrypto().digest("SHA-256", bufferOf(bytes));
  return new Uint8Array(digest);
}

export async function hmacSha256Browser(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await subtleCrypto().importKey(
    "raw",
    bufferOf(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await subtleCrypto().sign("HMAC", cryptoKey, bufferOf(message));
  return new Uint8Array(digest);
}

export function instantThreshold(): bigint {
  return (Q * BigInt(INSTANT_CRASH_BPS)) / BPS_DENOMINATOR;
}

export function nonInstantOutcomeCount(): bigint {
  return Q - instantThreshold();
}

export function crashPointBps(outcomeU: bigint): bigint | null {
  if (outcomeU < 0n || outcomeU >= Q) throw new Error("outcome U is outside the 53-bit range");
  const threshold = instantThreshold();
  if (outcomeU < threshold) return null;
  const denominator = outcomeU - threshold + 1n;
  const value = (BPS_DENOMINATOR * nonInstantOutcomeCount()) / denominator;
  return value > MAX_CRASH_BPS ? MAX_CRASH_BPS : value;
}

function q48Multiply(left: bigint, right: bigint): bigint {
  return (left * right) >> 48n;
}

function fixedLnRatio(numerator: bigint, denominator: bigint): bigint {
  const qOne = 1n << 48n;
  const difference = numerator - denominator;
  const sum = numerator + denominator;
  const z = (difference * qOne) / sum;
  const zSquared = q48Multiply(z, z);
  let term = z;
  let series = 0n;
  let divisor = 1n;
  for (let index = 0; index < 16; index += 1) {
    series += (term * 2n) / divisor;
    term = q48Multiply(term, zSquared);
    divisor += 2n;
  }
  return series;
}

export function crashTimeMillis(crashBps: bigint): bigint {
  if (crashBps <= BPS_DENOMINATOR) return 0n;
  const ratio = crashBps / BPS_DENOMINATOR;
  const powersOfTwo = BigInt(ratio.toString(2).length - 1);
  const reducedLn = fixedLnRatio(crashBps, BPS_DENOMINATOR << powersOfTwo);
  const lnTwo = fixedLnRatio(2n, 1n);
  const logarithmQ = powersOfTwo * lnTwo + reducedLn;
  return (logarithmQ * 50_000n) / (3n * (1n << 48n));
}

export function outcomeFromU(
  outcomeU: bigint,
): Omit<
  BrowserOutcome,
  "seedHex" | "seedCommitmentHex" | "roundId" | "digestHex" | "targetBps" | "targetWins"
> {
  const crashBps = crashPointBps(outcomeU);
  if (crashBps === null) {
    return {
      outcomeU,
      instantThreshold: instantThreshold(),
      nonInstantOutcomeCount: nonInstantOutcomeCount(),
      instantCrash: true,
      crashBps: BPS_DENOMINATOR,
      crashTimeMillis: 0n,
    };
  }
  return {
    outcomeU,
    instantThreshold: instantThreshold(),
    nonInstantOutcomeCount: nonInstantOutcomeCount(),
    instantCrash: false,
    crashBps,
    crashTimeMillis: crashTimeMillis(crashBps),
  };
}

export async function seedCommitmentBrowser(seed: Uint8Array): Promise<Uint8Array> {
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  return sha256Browser(seed);
}

export async function verifyOutcomeHex(
  seedHex: string,
  roundId: string,
  target?: string | bigint | number | null,
): Promise<BrowserOutcome> {
  const seed = hexToBytes(seedHex, 32);
  const normalizedRoundId = parseU64Decimal(roundId);
  const message = concatBytes(OUTCOME_DOMAIN, u64LE(normalizedRoundId));
  const digest = await hmacSha256Browser(seed, message);
  const outcomeU = readU64BE(digest) >> 11n;
  const outcome = outcomeFromU(outcomeU);
  const targetBps =
    target === undefined || target === null || target === "" ? null : parseTargetBps(target);
  return {
    ...outcome,
    seedHex: bytesToHex(seed),
    seedCommitmentHex: bytesToHex(await seedCommitmentBrowser(seed)),
    roundId: normalizedRoundId,
    digestHex: bytesToHex(digest),
    targetBps,
    targetWins: targetBps === null ? null : !outcome.instantCrash && outcome.crashBps >= targetBps,
  };
}

async function merkleLeaf(commitment: Uint8Array): Promise<Uint8Array> {
  return sha256Browser(concatBytes(new Uint8Array([0]), commitment));
}

async function merkleParent(left: Uint8Array, right: Uint8Array): Promise<Uint8Array> {
  if (left.length !== 32 || right.length !== 32) throw new Error("Merkle nodes must be 32 bytes");
  return sha256Browser(concatBytes(new Uint8Array([1]), left, right));
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

export async function verifyMerkleInclusion(input: {
  seed: Uint8Array;
  commitment?: Uint8Array;
  proof: readonly Uint8Array[];
  depth: number;
  leafIndex: bigint | number;
  pathBits?: number;
  expectedRoot: Uint8Array;
}): Promise<MerkleVerification> {
  if (!Number.isInteger(input.depth) || input.depth < 0 || input.depth > 24) {
    throw new Error("Merkle depth is outside the supported range");
  }
  if (input.proof.length < input.depth) throw new Error("Merkle proof is shorter than its depth");
  for (const sibling of input.proof) {
    if (sibling.length !== 32) throw new Error("Merkle siblings must be 32 bytes");
  }
  const index = typeof input.leafIndex === "bigint" ? input.leafIndex : BigInt(input.leafIndex);
  if (index < 0n || index >= 1n << BigInt(input.depth))
    throw new Error("Merkle index is outside the tree");
  if (input.expectedRoot.length !== 32) throw new Error("Merkle root must be 32 bytes");
  if (input.commitment !== undefined && input.commitment.length !== 32) {
    throw new Error("seed commitment must be 32 bytes");
  }
  const computedCommitment = await seedCommitmentBrowser(input.seed);
  if (input.commitment !== undefined && !equalBytes(computedCommitment, input.commitment)) {
    return {
      verified: false,
      commitmentHex: bytesToHex(computedCommitment),
      leafHex: "",
      computedRootHex: null,
      pathBits: 0,
      error: "seed commitment mismatch",
    };
  }
  const commitment = computedCommitment;
  const pathBits = Number(index & ((1n << BigInt(input.depth)) - 1n));
  if (input.pathBits !== undefined && input.pathBits !== pathBits) {
    throw new Error("Merkle path bits do not match the leaf index");
  }
  let computed = await merkleLeaf(commitment);
  for (let level = 0; level < input.depth; level += 1) {
    const sibling = input.proof[level];
    computed =
      ((index >> BigInt(level)) & 1n) === 0n
        ? await merkleParent(computed, sibling)
        : await merkleParent(sibling, computed);
  }
  const verified = equalBytes(computed, input.expectedRoot);
  return {
    verified,
    commitmentHex: bytesToHex(commitment),
    leafHex: bytesToHex(await merkleLeaf(commitment)),
    computedRootHex: bytesToHex(computed),
    pathBits,
    error: verified ? null : "computed Merkle root does not match the authenticated root",
  };
}

export async function firstSeedBrowser(master: Uint8Array): Promise<Uint8Array> {
  if (master.length !== 32) throw new Error("master seed must be 32 bytes");
  return sha256Browser(concatBytes(CHAIN_DOMAIN, master));
}

export async function nextSeedBrowser(seed: Uint8Array): Promise<Uint8Array> {
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  return sha256Browser(concatBytes(CHAIN_DOMAIN, seed));
}
