import { describe, expect, it } from "vitest";
import {
  evaluateProactiveCandidate,
  inQuietWindow,
  type ProactiveCandidate,
  type ProactivityPreferences,
} from "../../src/server/operations/proactive-guard.js";

const prefs: ProactivityPreferences = {
  timeZone: "America/New_York",
  quietStartHour: 22,
  quietEndHour: 7,
  minRelevance: { SUGGESTION: 0.7 },
  subBudgetLimitMicrousd: 100_000,
  subBudgetSpentMicrousd: 0,
};

// 2026-06-15T16:00:00Z = 12:00 in America/New_York (EDT) — outside the quiet window.
const NOON_NY = Date.UTC(2026, 5, 15, 16, 0, 0);
// 2026-06-15T07:30:00Z = 03:30 in America/New_York — inside the quiet window.
const NIGHT_NY = Date.UTC(2026, 5, 15, 7, 30, 0);

function candidate(overrides: Partial<ProactiveCandidate> = {}): ProactiveCandidate {
  return {
    dedupeKey: "evt-1",
    kind: "ALERT",
    relevance: 0.9,
    estimatedCostMicrousd: 1_000,
    preAuthorizedAction: false,
    critical: false,
    ...overrides,
  };
}

describe("proactivity guard", () => {
  it("delivers a relevant alert outside the quiet window", () => {
    const v = evaluateProactiveCandidate(candidate(), prefs, new Set(), NOON_NY);
    expect(v.decision).toBe("DELIVER");
  });

  it("drops duplicates by dedupe key before anything else", () => {
    const v = evaluateProactiveCandidate(candidate(), prefs, new Set(["evt-1"]), NOON_NY);
    expect(v.decision).toBe("DROP_DUPLICATE");
  });

  it("drops low-relevance suggestions at their stricter threshold", () => {
    const v = evaluateProactiveCandidate(
      candidate({ kind: "SUGGESTION", relevance: 0.6 }),
      prefs,
      new Set(),
      NOON_NY,
    );
    expect(v.decision).toBe("DROP_LOW_RELEVANCE");
  });

  it("holds an unapproved mission proposal for approval — it is a suggestion, not an action", () => {
    const v = evaluateProactiveCandidate(
      candidate({ kind: "MISSION_PROPOSAL", preAuthorizedAction: false }),
      prefs,
      new Set(),
      NOON_NY,
    );
    expect(v.decision).toBe("REQUIRE_APPROVAL");
  });

  it("drops when the proactivity sub-budget would be exceeded", () => {
    const v = evaluateProactiveCandidate(
      candidate({ estimatedCostMicrousd: 60_000 }),
      { ...prefs, subBudgetSpentMicrousd: 50_000 },
      new Set(),
      NOON_NY,
    );
    expect(v.decision).toBe("DROP_OVER_SUBBUDGET");
  });

  it("defers non-critical contact inside the quiet window", () => {
    const v = evaluateProactiveCandidate(candidate(), prefs, new Set(), NIGHT_NY);
    expect(v.decision).toBe("DEFER_QUIET_WINDOW");
  });

  it("lets a critical alert cross the quiet window", () => {
    const v = evaluateProactiveCandidate(candidate({ critical: true }), prefs, new Set(), NIGHT_NY);
    expect(v.decision).toBe("DELIVER");
  });

  it("computes the wrapping quiet window in local time", () => {
    expect(inQuietWindow(prefs, NIGHT_NY)).toBe(true);
    expect(inQuietWindow(prefs, NOON_NY)).toBe(false);
  });
});

describe("audit regressions (2026-12-13)", () => {
  it("A-05: a negative estimated cost cannot slip past the sub-budget (fail closed)", () => {
    const v = evaluateProactiveCandidate(
      candidate({ estimatedCostMicrousd: -50_000 }),
      { ...prefs, subBudgetSpentMicrousd: 90_000 },
      new Set(),
      NOON_NY,
    );
    expect(v.decision).toBe("DROP_OVER_SUBBUDGET");
    expect(v.reasons).toContain("invalid-budget-input");
  });

  it("A-05: a non-finite estimated cost cannot slip past the sub-budget (fail closed)", () => {
    const v = evaluateProactiveCandidate(
      candidate({ estimatedCostMicrousd: Number.NaN }),
      prefs,
      new Set(),
      NOON_NY,
    );
    expect(v.decision).toBe("DROP_OVER_SUBBUDGET");
  });
});
