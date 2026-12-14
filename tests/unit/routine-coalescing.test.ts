import {describe, expect, it} from "vitest";
import {classifyLateOccurrenceWindow, planCoalescedOccurrence} from "../../src/server/routines/late-occurrence-policy.js";

const day = (n: number) => `2026-12-${String(n).padStart(2,"0")}T00:00:00.000Z`;
const occurrences = Array.from({length: 12}, (_, i) => ({
  scheduledFor: day(i + 1), timeIdentity: i === 0 ? "nominal-first" : day(i + 1),
}));
const input = {after: "2026-11-30T23:59:59.999Z", now: day(12), occurrences,
  maxLatenessSeconds: 2 * 86_400, recoveryAuthorized: true};

describe("F04-T12 coalesced recovery decision", () => {
  it("covers the useful tail once, never the expired portion", () => {
    const result = planCoalescedOccurrence(input);
    expect(result.occurrence).toEqual({
      kind: "COALESCED", scheduledFor: day(12),
      timeIdentity: `window:${day(10)}:${day(12)}`,
      coveredWindow: {firstScheduledFor: day(10), lastScheduledFor: day(12), count: 3},
    });
    expect(result.decisions.filter(slot => slot.disposition === "SKIPPED_LATE")).toHaveLength(9);
  });

  it("does not depend on the recovery clock tick if the covered slots are unchanged", () => {
    const config = {...input, maxLatenessSeconds: 3 * 86_400 - 1};
    const retry = {...config, now: "2026-12-12T00:00:00.001Z"};
    expect(planCoalescedOccurrence(retry).occurrence).toEqual(planCoalescedOccurrence(config).occurrence);
  });

  it("requires explicit authorization and a currently eligible slot", () => {
    expect(planCoalescedOccurrence({...input, recoveryAuthorized: false}).occurrence).toBeNull();
    expect(planCoalescedOccurrence({...input, now: day(16)}).occurrence).toBeNull();
    expect(planCoalescedOccurrence({...input, occurrences: []}).occurrence).toBeNull();
  });

  it("rejects repeated or unordered slots before producing coverage", () => {
    expect(() => planCoalescedOccurrence({...input, occurrences: [occurrences[1]!, occurrences[0]!]})).toThrow();
    expect(() => planCoalescedOccurrence({...input, occurrences: [occurrences[0]!, occurrences[0]!]})).toThrow();
  });

  it("does not alter the existing SKIP and bounded catch-up policies", () => {
    const {after, now, maxLatenessSeconds} = input;
    const results = classifyLateOccurrenceWindow({after, now, occurrences,
      policy: {kind: "CATCH_UP_BOUNDED", maxLatenessSeconds, maxCatchUp: 2}});
    expect(results.slice(-3).map(slot => slot.disposition)).toEqual(["ELIGIBLE","ELIGIBLE","SKIPPED_LIMIT"]);
    expect(classifyLateOccurrenceWindow({after, now, occurrences,
      policy: {kind: "SKIP", maxLatenessSeconds}}).slice(-3)
      .every(slot => slot.disposition === "ELIGIBLE")).toBe(true);
  });
});
