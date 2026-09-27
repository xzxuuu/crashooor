import { CURVE_RATE_PER_SECOND, MAX_CRASH_BPS } from "./constants";

export function curveMultiplier(elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) {
    return 1;
  }
  return Math.exp(CURVE_RATE_PER_SECOND * (elapsedMs / 1_000));
}

export function curveBps(elapsedMs: number): bigint {
  const value = BigInt(Math.floor(curveMultiplier(elapsedMs) * 10_000));
  return value < MAX_CRASH_BPS ? value : MAX_CRASH_BPS;
}

export function formatBps(bps: bigint, decimals = 4): string {
  const scale = 10n ** BigInt(decimals);
  const whole = bps / scale;
  const fraction = (bps % scale).toString().padStart(decimals, "0");
  return decimals === 0 ? whole.toString() : `${whole.toString()}.${fraction}`;
}
