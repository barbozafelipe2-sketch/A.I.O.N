import type { AuthPool } from "../auth/identity.js";
import { readBrainUsageEvidence } from "../models/brain-usage-evidence.js";
import { summarizeMissionMetrics } from "./mission-metrics.js";

/**
 * Postgres reader for the mission metrics projection (Fase 09). Until
 * this module existed, `summarizeMissionMetrics` was an offline
 * projection with no hosted reader: the operations endpoints had no
 * durable-pool source. This reader selects, for one owner, the missions
 * that reached a terminal state inside the window and ALL of their
 * attempts, including the scoped child chats that execute cognitive steps
 * (the projection requires complete attempt sets per mission).
 *
 * Honest gaps, by construction:
 * - Token usage is read from confirmed brain attempts only. Missing or malformed
 *   input/output counts are reported as null (unknown) — never zero.
 * - Confirmed cost comes from `cost_ledger` CHARGE rows per attempt; an
 *   attempt without a CHARGE row has unknown cost (null), and an
 *   UNCERTAIN attempt's cost is null by the projection's own contract.
 * - `attemptCoverageComplete` is true exactly when the mission has at
 *   least one terminal attempt and no attempt still open; a mission
 *   with none (or with any in flight) reports unknown totals instead
 *   of a fabricated zero or a partial sum.
 * - Mission start/completion are the task's created/updated timestamps;
 *   PARTIAL and BLOCKED are included as separately counted snapshots, not successes.
 */

type MissionRow = { id: string; created_at: Date | string; updated_at: Date | string; status: string };
type AttemptRow = { id: string; task_id: string; status: string; brain_usage_ref:string|null };
type ChargeRow = { attempt_id: string; confirmed: string | number | null; estimated: string | number | null };

const ms = (value: Date | string) => (value instanceof Date ? value.getTime() : new Date(value).getTime());

export async function readMissionMetrics(
  pool: Pick<AuthPool, "query">,
  user: string,
  startMs: number,
  endMs: number,
) {
  const { rows: missions } = await pool.query<MissionRow>(
    `SELECT id, created_at, updated_at, status FROM tasks
      WHERE user_id = $1 AND kind = 'MISSION'
        AND status IN ('COMPLETED', 'FAILED', 'CANCELLED', 'PARTIAL', 'BLOCKED')
        AND updated_at >= to_timestamp($2::double precision / 1000)
        AND updated_at < to_timestamp($3::double precision / 1000)
      ORDER BY updated_at, id`,
    [user, startMs, endMs],
  );
  if (missions.length === 0) {
    return summarizeMissionMetrics({ startMs, endMs, missions: [], attempts: [] });
  }
  const missionIds = missions.map((m) => m.id);
  const { rows: attempts } = await pool.query<AttemptRow>(
    `SELECT a.id, m.id AS task_id, a.status,
            CASE WHEN a.status='CONFIRMED' AND o.tool_id='brain.generate' THEN a.usage_ref END AS brain_usage_ref
       FROM operation_attempts a
       JOIN operations o ON o.id = a.operation_id AND o.user_id = a.user_id
       JOIN tasks t ON t.id = o.task_id AND t.user_id = o.user_id
       JOIN tasks m ON m.user_id = t.user_id AND m.kind = 'MISSION'
         AND m.id = CASE WHEN t.kind = 'MISSION' THEN t.id ELSE t.root_task_id END
      WHERE a.user_id = $1 AND m.id = ANY($2::uuid[])
        AND (t.kind = 'MISSION' OR (
          t.kind = 'CHAT'
          AND t.parent_task_id = m.id
          AND t.project_id IS NOT DISTINCT FROM m.project_id
          AND t.conversation_id IS NOT DISTINCT FROM m.conversation_id
          AND t.authorized_scope->>'kind' = 'COGNITIVE_MISSION_STEP_V1'
          AND t.authorized_scope->>'missionId' = m.id::text
        ))
      ORDER BY a.id`,
    [user, missionIds],
  );
  const attemptIds = attempts.map((a) => a.id);
  const charges = new Map<string, {confirmed:number|null;estimated:number|null}>();
  if (attemptIds.length > 0) {
    const { rows: chargeRows } = await pool.query<ChargeRow>(
      `SELECT attempt_id, SUM(amount_microusd) FILTER (WHERE accuracy IN ('REPORTED','VERIFIED')) AS confirmed,
              SUM(amount_microusd) FILTER (WHERE accuracy = 'ESTIMATED') AS estimated
         FROM cost_ledger
        WHERE user_id = $1 AND attempt_id = ANY($2::uuid[]) AND entry_type = 'CHARGE'
        GROUP BY attempt_id`,
      [user, attemptIds],
    );
    for (const row of chargeRows) charges.set(row.attempt_id, {confirmed: row.confirmed==null?null:Number(row.confirmed),
      estimated: row.estimated==null?null:Number(row.estimated)});
  }
  // Only terminal attempt states are outcomes of the projection; a
  // mission with any attempt still RESERVED/DISPATCHING/NOT_EXECUTED has
  // incomplete coverage and must report unknown totals, not partial sums.
  const terminal = attempts.filter((a) => ["CONFIRMED", "FAILED", "UNCERTAIN"].includes(a.status));
  const terminalByMission = new Map<string, number>();
  for (const a of terminal) terminalByMission.set(a.task_id, (terminalByMission.get(a.task_id) ?? 0) + 1);
  const openByMission = new Map<string, number>();
  for (const a of attempts) {
    if (!["CONFIRMED", "FAILED", "UNCERTAIN"].includes(a.status)) {
      openByMission.set(a.task_id, (openByMission.get(a.task_id) ?? 0) + 1);
    }
  }
  return summarizeMissionMetrics({
    startMs,
    endMs,
    missions: missions.map((m) => ({
      missionId: m.id,
      startedAtMs: ms(m.created_at),
      completedAtMs: ms(m.updated_at),
      outcome: m.status as "COMPLETED" | "FAILED" | "CANCELLED" | "PARTIAL" | "BLOCKED",
      attemptCoverageComplete: (terminalByMission.get(m.id) ?? 0) > 0 && (openByMission.get(m.id) ?? 0) === 0,
    })),
    attempts: terminal.map((a) => {
      const usage=readBrainUsageEvidence(a.brain_usage_ref);
      return {
      attemptId: a.id,
      missionId: a.task_id,
      outcome: a.status as "CONFIRMED" | "FAILED" | "UNCERTAIN",
      confirmedMicrousd: a.status === "UNCERTAIN" ? null : charges.get(a.id)?.confirmed ?? null,
      estimatedMicrousd: a.status === "UNCERTAIN" ? null : charges.get(a.id)?.estimated ?? null,
      inputTokens: usage?.input ?? null,
      outputTokens: usage?.output ?? null,
      };
    }),
  });
}
