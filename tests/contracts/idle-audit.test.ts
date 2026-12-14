import { describe, expect, it } from "vitest";
import { reviewIdleAudit } from "../../src/server/operations/idle-audit.js";

const startMs = 1000, endMs = startMs + 24 * 60 * 60 * 1000;
const base = { startMs, endMs, journalComplete: true, mode: "ROUTINES_DISABLED" };
const attempt = { attemptId: "routine-attempt", startedAtMs: startMs, scope: "APPROVED_ROUTINE" };

describe("Phase 09 24-hour idle audit", () => {
  it("does not infer idle from an incomplete empty journal", () => {
    expect(reviewIdleAudit({ ...base, journalComplete: false, dispatches: [] }).status).toBe("INCONCLUSIVE");
    expect(reviewIdleAudit({ ...base, dispatches: [] }).status).toBe("PASS");
  });
  it("requires zero attempts in disabled mode, and deduplicates repeated journal rows", () => {
    expect(reviewIdleAudit({ ...base, dispatches: [attempt, attempt] }))
      .toEqual({ status: "FAIL", mode: "ROUTINES_DISABLED", observed: 1, disallowed: 1, unverified: 0 });
  });
  it("allows only independently classified authorized events in the enabled cohort", () => {
    const run = (scope: string) => reviewIdleAudit({
      ...base, mode: "APPROVED_ROUTINES_ONLY", dispatches: [{ ...attempt, scope }],
    });
    expect(run("APPROVED_ROUTINE").status).toBe("PASS");
    expect(run("UNVERIFIED").status).toBe("INCONCLUSIVE");
    expect(run("NO_AUTHORIZED_EVENT").status).toBe("FAIL");
  });
  it("rejects loose window boundaries and conflicting records", () => {
    expect(() => reviewIdleAudit({ ...base, endMs: endMs - 1, dispatches: [] })).toThrow("IDLE_AUDIT_INPUT_INVALID");
    expect(() => reviewIdleAudit({ ...base, dispatches: [{ ...attempt, startedAtMs: endMs }] }))
      .toThrow("IDLE_AUDIT_OUTSIDE_WINDOW");
    expect(() => reviewIdleAudit({ ...base, dispatches: [attempt, { ...attempt, scope: "UNVERIFIED" }] }))
      .toThrow("IDLE_AUDIT_RECORD_CONFLICT");
  });
});
