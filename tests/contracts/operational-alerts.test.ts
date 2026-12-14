import { describe, expect, it } from "vitest";
import {
  buildOperationalCandidates,
  evaluateOperationalAlerts,
  type MetricsSummaryLike,
} from "../../src/server/operations/operational-alerts.js";
import type { ProactivityPreferences } from "../../src/server/operations/proactive-guard.js";

const prefs: ProactivityPreferences = {
  timeZone: "America/New_York",
  quietStartHour: 22,
  quietEndHour: 7,
  minRelevance: { ALERT: 0.5 },
  subBudgetLimitMicrousd: 100_000,
  subBudgetSpentMicrousd: 0,
};

const NOON_UTC = Date.UTC(2026, 0, 15, 17, 0, 0); // 12:00 in America/New_York

function summary(overrides: Partial<MetricsSummaryLike> = {}): MetricsSummaryLike {
  return {
    window: { startMs: 1_000, endMs: 2_000 },
    missions: { counted: 4, failed: 0, nearestRankP95Ms: 500 },
    attempts: { uncertain: 0 },
    confirmedCostMicrousd: { total: 100, missingMissions: 0 },
    ...overrides,
  };
}

const limits = {
  costLimitMicrousd: 1_000,
  failedMissionLimit: 2,
  p95LatencyLimitMs: 5_000,
  alertOnUncertainAttempts: true,
};

describe("operational alerts (Fase 09 wiring)", () => {
  it("stays silent when nothing breaches a limit", () => {
    expect(buildOperationalCandidates(summary(), limits)).toEqual([]);
    expect(evaluateOperationalAlerts(summary(), limits, prefs, new Set(), NOON_UTC)).toEqual([]);
  });

  it("never invents a cost alert when the confirmed total is unknown", () => {
    const unknown = summary({ confirmedCostMicrousd: { total: null, missingMissions: 2 } });
    expect(buildOperationalCandidates(unknown, limits)).toEqual([]);
  });

  it("delivers a critical cost alert through the guard", () => {
    const hot = summary({ confirmedCostMicrousd: { total: 5_000, missingMissions: 0 } });
    const alert = evaluateOperationalAlerts(hot, limits, prefs, new Set(), NOON_UTC)[0]!;
    expect(alert.candidate.kind).toBe("ALERT");
    expect(alert.candidate.critical).toBe(true);
    expect(alert.decision).toBe("DELIVER");
  });

  it("dedupes the same breach in the same window", () => {
    const hot = summary({ confirmedCostMicrousd: { total: 5_000, missingMissions: 0 } });
    const candidate = buildOperationalCandidates(hot, limits)[0]!;
    const alert = evaluateOperationalAlerts(hot, limits, prefs, new Set([candidate.dedupeKey]), NOON_UTC)[0]!;
    expect(alert.decision).toBe("DROP_DUPLICATE");
  });

  it("defers a non-critical alert inside the quiet window but not a critical one", () => {
    const night = Date.UTC(2026, 0, 15, 4, 0, 0); // 23:00 previous day in America/New_York
    const failing = summary({ missions: { counted: 4, failed: 3, nearestRankP95Ms: 500 } });
    const failureAlert = evaluateOperationalAlerts(failing, limits, prefs, new Set(), night)[0]!;
    expect(failureAlert.decision).toBe("DEFER_QUIET_WINDOW");
    const hot = summary({ confirmedCostMicrousd: { total: 5_000, missingMissions: 0 } });
    const costAlert = evaluateOperationalAlerts(hot, limits, prefs, new Set(), night)[0]!;
    expect(costAlert.decision).toBe("DELIVER");
  });

  it("flags uncertain attempts only when the limit enables it", () => {
    const uncertain = summary({ attempts: { uncertain: 1 } });
    expect(buildOperationalCandidates(uncertain, limits)).toHaveLength(1);
    expect(buildOperationalCandidates(uncertain, { ...limits, alertOnUncertainAttempts: false })).toEqual([]);
  });

  it("rejects invalid limits instead of guessing", () => {
    expect(() => buildOperationalCandidates(summary(), { ...limits, costLimitMicrousd: -1 as never })).toThrow();
  });
});
