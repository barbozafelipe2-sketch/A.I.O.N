import { z } from "zod";

const id = z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
const unsigned = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const mission = z.object({
  missionId: id,
  startedAtMs: unsigned,
  completedAtMs: unsigned,
  outcome: z.enum(["COMPLETED", "FAILED", "CANCELLED", "PARTIAL", "BLOCKED"]),
  attemptCoverageComplete: z.boolean(),
}).strict().refine(row => row.completedAtMs >= row.startedAtMs);
const attempt = z.object({
  attemptId: id,
  missionId: id,
  outcome: z.enum(["CONFIRMED", "FAILED", "UNCERTAIN"]),
  confirmedMicrousd: unsigned.nullable(),
  estimatedMicrousd: unsigned.nullable().optional(),
  inputTokens: unsigned.nullable(),
  outputTokens: unsigned.nullable(),
}).strict().refine(row => row.outcome !== "UNCERTAIN" || (row.confirmedMicrousd === null && row.estimatedMicrousd == null));
const input = z.object({
  startMs: unsigned,
  endMs: unsigned,
  missions: z.array(mission).max(5000),
  attempts: z.array(attempt).max(20000),
}).strict().refine(x => x.startMs < x.endMs);

type Mission = z.infer<typeof mission>;
type Attempt = z.infer<typeof attempt>;
type Measure = { total: number | null; missingMissions: number };

function indexed<T>(rows: T[], key: (value: T) => string) {
  const byId = new Map<string, T>();
  for (const row of rows) {
    const k = key(row);
    const prior = byId.get(k);
    if (prior && JSON.stringify(prior) !== JSON.stringify(row)) throw Error("METRIC_RECORD_CONFLICT");
    byId.set(k, row);
  }
  return byId;
}

function sumForMission(raw: Attempt[], complete: boolean, key: "confirmedMicrousd" | "estimatedMicrousd" | "inputTokens" | "outputTokens") {
  // Coverage is not evidence of zero usage if no attempts were supplied.
  return !complete || raw.length === 0 || raw.some(a => a[key] == null)
    ? null
    : raw.reduce((sum, a) => sum + BigInt(a[key]!), 0n);
}

function measure(values: (bigint | null)[]): Measure {
  const missingMissions = values.filter(x => x === null).length;
  if (missingMissions > 0) return { total: null, missingMissions };
  const sum = values.reduce<bigint>((a, b) => a + (b ?? 0n), 0n);
  if (sum > BigInt(Number.MAX_SAFE_INTEGER)) throw Error("METRIC_TOTAL_OUT_OF_RANGE");
  return { total: Number(sum), missingMissions: 0 };
}

/** Phase 09 offline projection. Inputs must have been selected from a single
 * authorized owner's journal/ledger. It neither reads storage nor dispatches.
 * All attempts of each mission completed in [startMs, endMs) are included. */
export function summarizeMissionMetrics(value: unknown) {
  const check = input.safeParse(value);
  if (!check.success) throw Error("METRIC_INPUT_INVALID");
  const { startMs, endMs } = check.data;
  const missions = indexed(check.data.missions, (row: Mission) => row.missionId);
  const attempts = indexed(check.data.attempts, (row: Attempt) => row.attemptId);
  const byMission = new Map<string, Attempt[]>();
  for (const row of attempts.values()) {
    if (!missions.has(row.missionId)) throw Error("METRIC_UNBOUND_ATTEMPT");
    const list = byMission.get(row.missionId) ?? [];
    list.push(row);
    byMission.set(row.missionId, list);
  }
  const cohort = [...missions.values()].filter(row => row.completedAtMs >= startMs && row.completedAtMs < endMs);
  const latencies = cohort.map(row => row.completedAtMs - row.startedAtMs).sort((a, b) => a - b);
  const rows = cohort.map(row => {
    const list = byMission.get(row.missionId) ?? [];
    return {
      missionId: row.missionId,
      confirmedMicrousd: sumForMission(list, row.attemptCoverageComplete, "confirmedMicrousd"),
      estimatedMicrousd: sumForMission(list, row.attemptCoverageComplete, "estimatedMicrousd"),
      inputTokens: sumForMission(list, row.attemptCoverageComplete, "inputTokens"),
      outputTokens: sumForMission(list, row.attemptCoverageComplete, "outputTokens"),
      attempts: list.length,
      failedAttempts: list.filter(a => a.outcome === "FAILED").length,
      uncertainAttempts: list.filter(a => a.outcome === "UNCERTAIN").length,
    };
  });
  const values = (key: "confirmedMicrousd" | "estimatedMicrousd" | "inputTokens" | "outputTokens") => measure(rows.map(row => row[key]));
  return {
    window: { startMs, endMs },
    missions: {
      counted: cohort.length, completed: cohort.filter(row => row.outcome === "COMPLETED").length,
      failed: cohort.filter(row => row.outcome === "FAILED").length,
      cancelled: cohort.filter(row => row.outcome === "CANCELLED").length,
      partial: cohort.filter(row => row.outcome === "PARTIAL").length,
      blocked: cohort.filter(row => row.outcome === "BLOCKED").length,
      nearestRankP95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1] ?? null,
    },
    attempts: {
      observed: rows.reduce((sum, row) => sum + row.attempts, 0),
      failed: rows.reduce((sum, row) => sum + row.failedAttempts, 0),
      uncertain: rows.reduce((sum, row) => sum + row.uncertainAttempts, 0),
    },
    confirmedCostMicrousd: values("confirmedMicrousd"),
    ...(check.data.attempts.some(row=>row.estimatedMicrousd!==undefined)?{estimatedCostMicrousd:values("estimatedMicrousd")}:{}),
    inputTokens: values("inputTokens"),
    outputTokens: values("outputTokens"),
    perMission: rows.map(({ missionId, confirmedMicrousd,estimatedMicrousd }) => ({
      missionId, confirmedCostMicrousd: measure([confirmedMicrousd]).total,
      ...(check.data.attempts.some(row=>row.estimatedMicrousd!==undefined)?{estimatedCostMicrousd:measure([estimatedMicrousd]).total}:{}),
    })).sort((a, b) => a.missionId.localeCompare(b.missionId)),
  };
}
