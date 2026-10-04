import {
  BPS_DENOMINATOR,
  MAX_AUTO_CASHOUT_BPS,
  MIN_AUTO_CASHOUT_BPS,
  PAYOUT_CAP_BPS,
} from "@crashooor/protocol/constants";

export const HSOL_DECIMALS = 9;
export const LAMPORTS_PER_SOL = 1_000_000_000n;

/** Largest value the program can accept, since every amount is a u64. */
export const U64_MAX = (1n << 64n) - 1n;

export function parseBaseUnits(value: string, decimals = HSOL_DECIMALS): bigint {
  const normalized = value.trim();
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(normalized)) {
    throw new Error("Enter a valid positive decimal amount");
  }
  const [whole, fraction = ""] = normalized.split(".");
  if (fraction.length > decimals) {
    throw new Error(`Amount supports at most ${decimals} decimal places`);
  }
  const paddedFraction = fraction.padEnd(decimals, "0");
  const baseUnits = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(paddedFraction || "0");
  // Every amount reaches the program as a u64. Reject an over-large value here
  // so the form explains it, rather than letting the instruction builder throw
  // "unsigned instruction value is out of range" with no field to point at.
  if (baseUnits > U64_MAX) {
    throw new Error("Amount is larger than the program can represent");
  }
  return baseUnits;
}

export function formatBaseUnits(
  value: bigint,
  decimals = HSOL_DECIMALS,
  maximumFractionDigits = 2,
): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = absolute / scale;
  const fraction = (absolute % scale).toString().padStart(decimals, "0");
  const trimmed = fraction.slice(0, maximumFractionDigits).replace(/0+$/, "");
  const suffix = trimmed ? `.${trimmed}` : "";
  return `${negative ? "-" : ""}${whole.toString()}${suffix}`;
}

export function formatSol(lamports: bigint, maximumFractionDigits = 2): string {
  return formatBaseUnits(lamports, 9, maximumFractionDigits);
}

export function parseAutoCashoutBps(value: string): number {
  const normalized = value.trim();
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,4})?$/.test(normalized)) {
    throw new Error("Enter a multiplier with up to four decimal places");
  }
  const [whole, fraction = ""] = normalized.split(".");
  const bps = Number(BigInt(whole) * 10_000n + BigInt(fraction.padEnd(4, "0")));
  if (!Number.isSafeInteger(bps) || bps < MIN_AUTO_CASHOUT_BPS || bps > MAX_AUTO_CASHOUT_BPS) {
    throw new Error("Auto-cashout must be between 1.00x and 99.9999x");
  }
  return bps;
}

export function formatMultiplierBps(bps: bigint): string {
  const whole = bps / BPS_DENOMINATOR;
  const fraction = (bps % BPS_DENOMINATOR).toString().padStart(2, "0").replace(/0+$/, "");
  return `${whole.toString()}${fraction ? `.${fraction}` : ""}x`;
}

export function formatIntegerRatio(
  numerator: bigint,
  denominator: bigint,
  fractionDigits = 6,
): string | null {
  if (
    denominator <= 0n ||
    !Number.isInteger(fractionDigits) ||
    fractionDigits < 0 ||
    fractionDigits > 30
  ) {
    return null;
  }
  const scale = 10n ** BigInt(fractionDigits);
  const negative = numerator < 0n;
  const absolute = negative ? -numerator : numerator;
  const product = absolute * scale;
  let rounded = product / denominator;
  const remainder = product % denominator;
  if (remainder * 2n >= denominator) rounded += 1n;
  const whole = rounded / scale;
  const fraction = (rounded % scale).toString().padStart(fractionDigits, "0");
  return `${negative ? "-" : ""}${whole.toString()}${fractionDigits > 0 ? `.${fraction}` : ""}`;
}

export function remainingPayoutCapacity(
  totalCapLamports: bigint | null,
  reservedPayoutLamports: bigint | null,
): bigint | null {
  if (totalCapLamports === null || reservedPayoutLamports === null) return null;
  if (totalCapLamports <= 0n || totalCapLamports <= reservedPayoutLamports) return 0n;
  return totalCapLamports - reservedPayoutLamports;
}

export function bankrollHeadroom(
  vaultLamports: bigint,
  hsolSupplyLamports: bigint,
  reservedPayoutLamports: bigint,
): bigint {
  const headroom = vaultLamports - hsolSupplyLamports - reservedPayoutLamports;
  return headroom > 0n ? headroom : 0n;
}

export function formatMultiplierInput(bps: number): string {
  return (bps / 100).toFixed(2);
}

export function maxPayoutForStake(stakeLamports: bigint, autoCashoutBps: number): bigint {
  if (stakeLamports <= 0n) throw new Error("Stake must be positive");
  if (autoCashoutBps <= 0) throw new Error("Auto-cashout must be positive");
  return (stakeLamports * BigInt(autoCashoutBps)) / BPS_DENOMINATOR;
}

export function roundPayoutCapacity(
  availableLamports: bigint,
  payoutCapBps = Number(PAYOUT_CAP_BPS),
): bigint {
  if (availableLamports <= 0n || payoutCapBps <= 0) return 0n;
  return (availableLamports * BigInt(payoutCapBps)) / 10_000n;
}

export function formatCountdown(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${hours.toString().padStart(2, "0")}:${minutes.toString().padStart(2, "0")}:${seconds
    .toString()
    .padStart(2, "0")}`;
}

/**
 * Renders a span of seconds as a human duration, for example `24 h` or `1 h 1 m`.
 *
 * This exists because the withdrawal panel reports the cooldown it recovered from the
 * chain, and it was labelling a raw seconds count as hours. An 86,400 second cooldown
 * was displayed as `86400 h`, which reads as a ten year lock on a twenty four hour one.
 * In the panel whose entire job is to state what the contract actually did, a number
 * that is wrong by three thousand six hundred times is worse than showing nothing.
 *
 * At most two units are shown so the value stays readable in a narrow column.
 */
export function formatDurationSeconds(seconds: bigint | number): string {
  let total: number;
  try {
    total = typeof seconds === "bigint" ? Number(seconds) : seconds;
  } catch {
    return String(seconds);
  }
  if (!Number.isFinite(total) || total < 0) return "—";
  const whole = Math.floor(total);
  const units: [number, string][] = [
    [Math.floor(whole / 86_400), "d"],
    [Math.floor((whole % 86_400) / 3_600), "h"],
    [Math.floor((whole % 3_600) / 60), "m"],
    [whole % 60, "s"],
  ];
  const parts: string[] = [];
  for (const [value, suffix] of units) {
    if (value > 0) parts.push(`${value} ${suffix}`);
    if (parts.length === 2) break;
  }
  return parts.length === 0 ? "0 s" : parts.join(" ");
}

/**
 * A one line, honest description of a bet that has already been placed.
 *
 * This exists because the panel used to keep offering a bet after one was placed in the
 * same round. The program keys a bet by round and player, so the second attempt cannot
 * succeed; the user paid a fee to find out, and the button gave no hint that the round
 * was already theirs.
 *
 * Payout wording is careful in the same way the rest of the app is: a Won bet has reached
 * its target but the chain has not yet marked it Paid, and saying it paid would be
 * claiming a transfer that has not happened.
 */
export function describeBetOutcome(bet: {
  stakeLamports: bigint;
  autoCashoutBps: number;
  maxPayoutLamports: bigint;
  status: "Pending" | "Won" | "Lost" | "Paid" | "Refunded";
}): string {
  const stake = formatSol(bet.stakeLamports, 4);
  const target = formatMultiplierBps(BigInt(bet.autoCashoutBps));
  switch (bet.status) {
    case "Pending":
      return `Bet placed: ${stake} SOL at ${target}. Waiting for the crash point.`;
    case "Won":
      return `Reached ${target}, payout of ${formatSol(bet.maxPayoutLamports, 4)} SOL awaiting settlement.`;
    case "Paid":
      return `Paid ${formatSol(bet.maxPayoutLamports, 4)} SOL at ${target}.`;
    case "Refunded":
      return `Refunded. ${stake} SOL returned because the round did not run.`;
    case "Lost":
      return `Lost. The crash point came before ${target}.`;
  }
}

/** True when this wallet already has a bet recorded for the round. */
export function hasBetForRound(
  bet: { roundId: bigint } | null | undefined,
  roundId: string | null,
): boolean {
  if (bet === null || bet === undefined || roundId === null) return false;
  return bet.roundId.toString() === roundId;
}

export function shortAddress(value: string, visible = 4): string {
  if (value.length <= visible * 2 + 2) return value;
  return `${value.slice(0, visible)}…${value.slice(-visible)}`;
}

export function formatCompact(value: bigint, decimals = 2): string {
  const formatted = formatBaseUnits(value, decimals, decimals);
  const numeric = Number(formatted);
  if (!Number.isFinite(numeric)) return formatted;
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(
    numeric,
  );
}
