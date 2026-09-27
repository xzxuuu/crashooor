import { createHash, createHmac } from "node:crypto";

export type Bytes = Uint8Array;

export function concatBytes(...parts: Bytes[]): Bytes {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

export function toHex(bytes: Bytes): string {
  return Buffer.from(bytes).toString("hex");
}

export function fromHex(value: string): Bytes {
  if (value.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(value)) {
    throw new Error("invalid hexadecimal string");
  }
  return new Uint8Array(Buffer.from(value, "hex"));
}

export function sha256(bytes: Bytes): Bytes {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

export function hmacSha256(key: Bytes, message: Bytes): Bytes {
  return new Uint8Array(createHmac("sha256", key).update(message).digest());
}

export function readU64BE(bytes: Bytes, offset = 0): bigint {
  if (offset < 0 || offset + 8 > bytes.length) {
    throw new Error("u64 read out of bounds");
  }
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value = (value << 8n) | BigInt(bytes[offset + index]);
  }
  return value;
}

export function readU64LE(bytes: Bytes, offset = 0): bigint {
  if (offset < 0 || offset + 8 > bytes.length) {
    throw new Error("u64 read out of bounds");
  }
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + index]);
  }
  return value;
}

export function u64LE(value: bigint | number): Bytes {
  const normalized = typeof value === "bigint" ? value : BigInt(value);
  if (normalized < 0n || normalized > 0xffff_ffff_ffff_ffffn) {
    throw new Error("value is outside u64");
  }
  const output = new Uint8Array(8);
  let remaining = normalized;
  for (let index = 0; index < 8; index += 1) {
    output[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return output;
}

export function seedCommitment(seed: Bytes): Bytes {
  if (seed.length !== 32) {
    throw new Error("seed must be 32 bytes");
  }
  return sha256(seed);
}

export function chainLeafHash(commitment: Bytes): Bytes {
  if (commitment.length !== 32) {
    throw new Error("seed commitment must be 32 bytes");
  }
  return sha256(concatBytes(new Uint8Array([0]), commitment));
}

export function hashPair(left: Bytes, right: Bytes): Bytes {
  if (left.length !== 32 || right.length !== 32) {
    throw new Error("merkle nodes must be 32 bytes");
  }
  return sha256(concatBytes(new Uint8Array([1]), left, right));
}

export function nextSeed(domain: Bytes, previousSeed: Bytes): Bytes {
  return sha256(concatBytes(domain, previousSeed));
}

export function firstSeed(domain: Bytes, masterSeed: Bytes): Bytes {
  return sha256(concatBytes(domain, masterSeed));
}

export function* iterateSeedChain(
  domain: Bytes,
  masterSeed: Bytes,
  count: bigint,
): Generator<Bytes> {
  if (count < 0n) {
    throw new Error("count must not be negative");
  }
  let current = firstSeed(domain, masterSeed);
  for (let index = 0n; index < count; index += 1n) {
    yield current;
    current = nextSeed(domain, current);
  }
}

export function bytesEqual(left: Bytes, right: Bytes): boolean {
  if (left.length !== right.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}
