export function reconnectDelay(attempt: number, random = Math.random): number {
  const normalizedAttempt = Math.max(0, Math.min(10, Math.floor(attempt)));
  const base = Math.min(30_000, 500 * 2 ** normalizedAttempt);
  return base + Math.floor(random() * 300);
}

export function isStale(lastMessageAtMs: number, nowMs: number, thresholdMs = 2_500): boolean {
  return lastMessageAtMs > 0 && nowMs - lastMessageAtMs > thresholdMs;
}
