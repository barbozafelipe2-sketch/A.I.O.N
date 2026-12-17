// Background Functions allow 15 min per invocation. Keep a margin for loading
// context, saving the receipt and settling the ledger. AWL is unchanged.
export const LEGACY_CHAT_TIMEOUT_MS = 120_000;
export const NATIVE_CHAT_TIMEOUT_MS = 300_000;
export const MAX_CHAT_TIMEOUT_MS = 600_000;

export function chatExecutionWindow(transport: "native" | "awl", nativeOverride?: string) {
  const parsed = nativeOverride && /^\d{1,6}$/.test(nativeOverride) ? Number(nativeOverride) : 0;
  const timeoutMs = transport === "awl" ? LEGACY_CHAT_TIMEOUT_MS
    : parsed >= 1_000 && parsed <= MAX_CHAT_TIMEOUT_MS ? parsed : NATIVE_CHAT_TIMEOUT_MS;
  return {timeoutMs, leaseSeconds: chatLeaseSeconds(timeoutMs)};
}

export function chatLeaseSeconds(timeoutMs: number) {
  // Never shorten the existing lease. Keep one minute for preparation and
  // settlement so ordinary recovery doesn't race a longer in-flight request.
  return Math.max(180, Math.ceil(timeoutMs / 1000) + 60);
}
