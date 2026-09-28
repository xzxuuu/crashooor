export const WITHDRAWAL_COOLDOWN_SECONDS = 86_400;

/**
 * The program floors every requested cooldown at this many seconds, so a
 * shortened cooldown can never become an instant drain. Mirrors
 * MIN_WITHDRAWAL_COOLDOWN_SECONDS in the program.
 */
export const MIN_WITHDRAWAL_COOLDOWN_SECONDS = 60;

function normalizeTimestamp(value: bigint | number): bigint {
  const normalized = typeof value === "bigint" ? value : BigInt(value);
  if (normalized < 0n || normalized > 0x7fff_ffff_ffff_ffffn) {
    throw new Error("timestamp is outside the supported range");
  }
  return normalized;
}

/**
 * The cooldown a request unlocks at, given the cooldown it was created with.
 *
 * The cooldown is per request, not a constant: `request_withdraw` takes it as an
 * argument so the withdrawal path can be exercised without waiting a full day.
 * It is clamped to the same minimum the program enforces, so this mirrors the
 * chain rather than predicting something stricter.
 *
 * Prefer reading `unlockAt` from the account. This exists for clients that have
 * to schedule something locally before the account is fetched, and it is only
 * correct if the caller passes the same cooldown that was requested.
 */
export function withdrawalUnlockAt(
  requestedAt: bigint | number,
  cooldownSeconds: bigint | number = BigInt(WITHDRAWAL_COOLDOWN_SECONDS),
): bigint {
  const cooldown = normalizeCooldown(cooldownSeconds);
  const unlockAt = normalizeTimestamp(requestedAt) + cooldown;
  if (unlockAt > 0x7fff_ffff_ffff_ffffn) throw new Error("withdrawal unlock overflows i64");
  return unlockAt;
}

export function withdrawalIsUnlocked(
  requestedAt: bigint | number,
  now: bigint | number,
  cooldownSeconds: bigint | number = BigInt(WITHDRAWAL_COOLDOWN_SECONDS),
): boolean {
  return normalizeTimestamp(now) >= withdrawalUnlockAt(requestedAt, cooldownSeconds);
}

/** The cooldown a request was created under, recoverable from its two timestamps. */
export function withdrawalCooldownSeconds(
  requestedAt: bigint | number,
  unlockAt: bigint | number,
): bigint {
  const from = normalizeTimestamp(requestedAt);
  const to = normalizeTimestamp(unlockAt);
  if (to < from) throw new Error("withdrawal unlock precedes its request");
  return to - from;
}

function normalizeCooldown(value: bigint | number): bigint {
  const cooldown = typeof value === "bigint" ? value : BigInt(value);
  if (cooldown < BigInt(MIN_WITHDRAWAL_COOLDOWN_SECONDS)) {
    throw new Error(
      `withdrawal cooldown is below the program minimum of ${MIN_WITHDRAWAL_COOLDOWN_SECONDS}s`,
    );
  }
  return cooldown;
}
