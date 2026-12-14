import { z } from "zod";

const hour = 60 * 60 * 1000;
const ms = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const identifier = z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
const input = z.object({
  mode: z.enum(["ROUTINES_DISABLED", "APPROVED_ROUTINES_ONLY"]),
  startMs: ms,
  endMs: ms,
  journalComplete: z.boolean(),
  dispatches: z.array(z.object({
    attemptId: identifier,
    startedAtMs: ms,
    scope: z.enum(["APPROVED_ROUTINE", "NO_AUTHORIZED_EVENT", "UNVERIFIED"]),
  }).strict()).max(20_000),
}).strict().refine(value => value.endMs - value.startMs === 24 * hour);

/** Evaluates a 24-hour cohort from an independently verified dispatch audit.
 * Scope and journal completeness must come from the durable backend. A pass
 * on synthetic input is not evidence that a deployed process was idle. */
export function reviewIdleAudit(raw: unknown) {
  const parsed = input.safeParse(raw);
  if (!parsed.success) throw Error("IDLE_AUDIT_INPUT_INVALID");
  const { startMs, endMs, mode, journalComplete } = parsed.data;
  const unique = new Map<string, typeof parsed.data.dispatches[number]>();
  for (const item of parsed.data.dispatches) {
    if (item.startedAtMs < startMs || item.startedAtMs >= endMs) throw Error("IDLE_AUDIT_OUTSIDE_WINDOW");
    const prior = unique.get(item.attemptId);
    if (prior && (prior.startedAtMs !== item.startedAtMs || prior.scope !== item.scope)) {
      throw Error("IDLE_AUDIT_RECORD_CONFLICT");
    }
    unique.set(item.attemptId, item);
  }
  const rows = [...unique.values()];
  const unverified = rows.filter(item => item.scope === "UNVERIFIED").length;
  const disallowed = mode === "ROUTINES_DISABLED"
    ? rows.length
    : rows.filter(item => item.scope === "NO_AUTHORIZED_EVENT").length;
  const status = disallowed > 0 ? "FAIL"
    : !journalComplete || unverified > 0 ? "INCONCLUSIVE"
    : "PASS";
  return { status, mode, observed: rows.length, disallowed, unverified };
}
