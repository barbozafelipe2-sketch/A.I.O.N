/** Only stable user-actionable vocabulary belongs in a chat response. */
const allowed = new Set([
  "CONTEXT_CHUNK_NEXT", "CHUNK_OUTPUT_REQUIRES_REVIEW", "CONTEXT_REQUIRES_CHUNKING",
  "RESPONSE_CONTINUATION", "CONTINUATION_OVERLAP_REVIEW", "RESPONSE_REQUIRES_CONTINUATION_OR_REVIEW",
  "INSUFFICIENT_BUDGET", "EFFECT_RECONCILIATION_REQUIRED",
]);
export function publicChatTaskReason(reason: string | null): string | null {
  return reason !== null && allowed.has(reason) ? reason : null;
}
