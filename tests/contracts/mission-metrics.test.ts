import { describe, expect, it } from "vitest";
import { summarizeMissionMetrics } from "../../src/server/operations/mission-metrics.js";

const window = { startMs: 1000, endMs: 2000 };
const base = { missionId: "m-one", startedAtMs: 900, completedAtMs: 1000, outcome: "COMPLETED", attemptCoverageComplete: true };
const detail = { attemptId: "a-one", missionId: base.missionId, outcome: "CONFIRMED", confirmedMicrousd: 1200, inputTokens: 7, outputTokens: 3 };

describe("offline Phase 09 mission metrics", () => {
  it("deduplicates rows, keeps attempts separate from missions and counts every reconciled retry cost", () => {
    const r = summarizeMissionMetrics({
      ...window, missions: [base, base],
      attempts: [detail, detail, { ...detail, attemptId: "a-two", outcome: "FAILED", confirmedMicrousd: 200 }],
    });
    expect(r.missions).toEqual({ counted: 1, completed: 1, failed: 0, cancelled: 0, partial: 0, blocked: 0, nearestRankP95Ms: 100 });
    expect(r.attempts).toEqual({ observed: 2, failed: 1, uncertain: 0 });
    expect(r.confirmedCostMicrousd).toEqual({ total: 1400, missingMissions: 0 });
    expect(r.inputTokens.total).toBe(14);
    expect(r.perMission).toEqual([{ missionId: "m-one", confirmedCostMicrousd: 1400 }]);
  });

  it("uses a half-open cohort window and nearest-rank latency, excluding unrelated completions", () => {
    const missions = Array.from({ length: 20 }, (_, i) => ({
      ...base, missionId: "m-" + i, startedAtMs: 1000 - i, completedAtMs: 1000,
      outcome: i === 19 ? "FAILED" : "COMPLETED",
    }));
    const r = summarizeMissionMetrics({
      ...window, missions: [...missions, { ...base, missionId: "excluded", completedAtMs: 2000 }], attempts: [],
    });
    expect(r.missions).toEqual({ counted: 20, completed: 19, failed: 1, cancelled: 0, partial: 0, blocked: 0, nearestRankP95Ms: 18 });
    expect(r.confirmedCostMicrousd).toEqual({ total: null, missingMissions: 20 });
    expect(summarizeMissionMetrics({ ...window, missions: [], attempts: [] }).missions.nearestRankP95Ms).toBeNull();
  });

  it("does not report unknown coverage or unresolved cost as zero", () => {
    const r = summarizeMissionMetrics({
      ...window, missions: [base, { ...base, missionId: "m-other", attemptCoverageComplete: false }],
      attempts: [{ ...detail, outcome: "UNCERTAIN", confirmedMicrousd: null, inputTokens: null }],
    });
    expect(r.attempts.uncertain).toBe(1);
    expect(r.confirmedCostMicrousd).toEqual({ total: null, missingMissions: 2 });
    expect(r.inputTokens).toEqual({ total: null, missingMissions: 2 });
    expect(r.outputTokens).toEqual({ total: null, missingMissions: 1 });
    expect(r.perMission.every(item => item.confirmedCostMicrousd === null)).toBe(true);
  });

  it("rejects negative or inconsistent readings without silently dropping them", () => {
    const make = (attempts: unknown[]) => summarizeMissionMetrics({ ...window, missions: [base], attempts });
    expect(() => make([{ ...detail, inputTokens: -1 }])).toThrow("METRIC_INPUT_INVALID");
    expect(() => make([{ ...detail, missionId: "absent" }])).toThrow("METRIC_UNBOUND_ATTEMPT");
    expect(() => make([detail, { ...detail, outputTokens: 4 }])).toThrow("METRIC_RECORD_CONFLICT");
    expect(() => make([{ ...detail, confirmedMicrousd: Number.MAX_SAFE_INTEGER }, { ...detail, attemptId: "a-two" }]))
      .toThrow("METRIC_TOTAL_OUT_OF_RANGE");
  });
});
