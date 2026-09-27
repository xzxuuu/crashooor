export const WITHDRAWAL_COOLDOWN_SECONDS = 86_400;

function normalizeTimestamp(value: bigint | number): bigint {
  const normalized = typeof value === "bigint" ? value : BigInt(value);
  if (normalized < 0n || normalized > 0x7fff_ffff_ffff_ffffn) {
    throw new Error("timestamp is outside the supported range");
  }
  return normalized;
}

export function withdrawalUnlockAt(requestedAt: bigint | number): bigint {
  const unlockAt = normalizeTimestamp(requestedAt) + BigInt(WITHDRAWAL_COOLDOWN_SECONDS);
  if (unlockAt > 0x7fff_ffff_ffff_ffffn) throw new Error("withdrawal unlock overflows i64");
  return unlockAt;
}

export function withdrawalIsUnlocked(requestedAt: bigint | number, now: bigint | number): boolean {
  return normalizeTimestamp(now) >= withdrawalUnlockAt(requestedAt);
}
