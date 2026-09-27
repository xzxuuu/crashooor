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
import { firstSeed, hmacSha256, nextSeed, readU64BE, u64LE } from "./crypto";

export type GameOutcome = {
  outcomeU: bigint;
  crashBps: bigint;
  instantCrash: boolean;
  crashTimeMillis: bigint;
};

export function instantThreshold(): bigint {
  return (Q * INSTANT_CRASH_BPS) / BPS_DENOMINATOR;
}

export function nonInstantOutcomeCount(): bigint {
  return Q - instantThreshold();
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
  if (crashBps <= BPS_DENOMINATOR) {
    return 0n;
  }
  const numerator = crashBps;
  let denominator = BPS_DENOMINATOR;
  const ratio = numerator / denominator;
  const powersOfTwo = BigInt(ratio.toString(2).length - 1);
  denominator <<= powersOfTwo;
  const reducedLn = fixedLnRatio(numerator, denominator);
  const lnTwo = fixedLnRatio(2n, 1n);
  const logarithmQ = powersOfTwo * lnTwo + reducedLn;
  return (logarithmQ * 50_000n) / (3n * (1n << 48n));
}

export function crashPointBps(outcomeU: bigint): bigint | null {
  if (outcomeU < 0n || outcomeU >= Q) {
    throw new Error("outcome_u is outside the 53-bit range");
  }
  const threshold = instantThreshold();
  if (outcomeU < threshold) {
    return null;
  }
  const denominator = outcomeU - threshold + 1n;
  const value = (BPS_DENOMINATOR * nonInstantOutcomeCount()) / denominator;
  return value > MAX_CRASH_BPS ? MAX_CRASH_BPS : value;
}

export function outcomeFromU(outcomeU: bigint): GameOutcome {
  const crashBps = crashPointBps(outcomeU);
  if (crashBps === null) {
    return {
      outcomeU,
      crashBps: BPS_DENOMINATOR,
      instantCrash: true,
      crashTimeMillis: 0n,
    };
  }
  return {
    outcomeU,
    crashBps,
    instantCrash: false,
    crashTimeMillis: crashTimeMillis(crashBps),
  };
}

export function deriveOutcome(seed: Uint8Array, roundId: bigint | number): GameOutcome {
  if (seed.length !== 32) {
    throw new Error("seed must be 32 bytes");
  }
  const normalizedRoundId = typeof roundId === "bigint" ? roundId : BigInt(roundId);
  if (normalizedRoundId < 0n || normalizedRoundId > 0xffff_ffff_ffff_ffffn) {
    throw new Error("round_id is outside u64");
  }
  const message = new Uint8Array(OUTCOME_DOMAIN.length + 8);
  message.set(OUTCOME_DOMAIN, 0);
  message.set(u64LE(normalizedRoundId), OUTCOME_DOMAIN.length);
  const digest = hmacSha256(seed, message);
  const outcomeU = readU64BE(digest, 0) >> 11n;
  return outcomeFromU(outcomeU);
}

export function seedAt(masterSeed: Uint8Array, index: bigint | number): Uint8Array {
  const normalizedIndex = typeof index === "bigint" ? index : BigInt(index);
  if (normalizedIndex < 0n || normalizedIndex > 9_999_999n) {
    throw new Error("seed index is outside the ten-million-leaf batch");
  }
  let current = firstSeed(CHAIN_DOMAIN, masterSeed);
  for (let position = 0n; position < normalizedIndex; position += 1n) {
    current = nextSeed(CHAIN_DOMAIN, current);
  }
  return current;
}

export function requestedGrossPayout(stakeLamports: bigint, autoCashoutBps: bigint): bigint {
  if (stakeLamports <= 0n) {
    throw new Error("stake must be positive");
  }
  if (autoCashoutBps < MIN_AUTO_CASHOUT_BPS || autoCashoutBps > MAX_AUTO_CASHOUT_BPS) {
    throw new Error("auto-cashout is outside the supported range");
  }
  return (stakeLamports * autoCashoutBps) / BPS_DENOMINATOR;
}

export function isWinner(instantCrash: boolean, crashBps: bigint, autoCashoutBps: bigint): boolean {
  return !instantCrash && crashBps >= autoCashoutBps;
}

export function exactGrossEvNumerator(targetBps: bigint): bigint {
  if (targetBps <= 0n) {
    throw new Error("target must be positive");
  }
  const nonInstant = nonInstantOutcomeCount();
  const winningDenominators = (BPS_DENOMINATOR * nonInstant) / targetBps;
  return targetBps * (winningDenominators < nonInstant ? winningDenominators : nonInstant);
}

export function exactInstantNumerator(): bigint {
  return instantThreshold() * BPS_DENOMINATOR;
}
