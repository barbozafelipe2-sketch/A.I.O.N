import { randomUUID } from "node:crypto";
import type { AuthPool } from "../auth/identity.js";
import {
  isSkillPermission,
  type HomologationEvidence,
  type SkillHomologationPort,
  type SkillUsagePort,
  type SkillUsageRecord,
} from "./execution.js";

/**
 * Postgres adapters for the skill execution gate (Fase 06).
 *
 * Homologation evidence is the latest APPROVED row of skill_versions — the
 * table the human homologation flow writes (status, approval_ref and, since
 * migration 0005, the granted_permissions recorded at approval time). No
 * APPROVED row means no authorization: the gate denies and records.
 *
 * Usage evidence is persisted in audit_events (one row per decision, with
 * only safe metadata — never skill content or task content) and, when an
 * authorized use carries a measured cost, in cost_ledger under the
 * "skill:execution" category with a unique event key per decision.
 */
export function createPostgresSkillHomologation(pool: AuthPool): SkillHomologationPort {
  return {
    async homologationFor(skillId: string) {
      const { rows: [row] } = await pool.query<{
        approval_ref: string | null;
        granted_permissions: unknown;
      }>(
        `SELECT approval_ref, granted_permissions FROM skill_versions
         WHERE skill_id = $1 AND status = 'APPROVED' AND approval_ref IS NOT NULL
         ORDER BY version DESC LIMIT 1`,
        [skillId],
      );
      if (!row?.approval_ref) return null;
      const granted = Array.isArray(row.granted_permissions)
        ? row.granted_permissions.filter(
            (p): p is HomologationEvidence["grantedPermissions"][number] =>
              typeof p === "string" && isSkillPermission(p),
          )
        : [];
      const evidence: HomologationEvidence = {
        status: "APPROVED",
        approvalRef: row.approval_ref,
        grantedPermissions: granted,
      };
      return evidence;
    },
  };
}

export function createPostgresSkillUsage(pool: AuthPool): SkillUsagePort {
  return {
    async recordUsage(record: SkillUsageRecord) {
      const eventId = randomUUID();
      await pool.query(
        `INSERT INTO audit_events
           (user_id, actor_type, actor_id, event_type, resource_type, resource_id,
            correlation_id, safe_metadata, occurred_at)
         VALUES ($1, 'SYSTEM', 'skill-execution-gate', $2, 'SKILL', $3, $4, $5::jsonb, $6)`,
        [
          record.userId,
          record.eventType,
          record.skillId,
          record.taskId,
          JSON.stringify({
            trigger: record.trigger,
            requestedPermissions: record.requestedPermissions,
            grantedPermissions: record.grantedPermissions,
            approvalRef: record.approvalRef,
            denialReason: record.denialReason,
            utility: record.utility,
            costMicrousd: record.costMicrousd,
          }),
          record.occurredAt,
        ],
      );
      if (record.eventType === "SKILL_AUTHORIZED" && record.costMicrousd > 0) {
        await pool.query(
          `INSERT INTO cost_ledger
             (user_id, category, amount_microusd, entry_type, accuracy, occurred_at, event_key)
           VALUES ($1, 'skill:execution', $2, 'CHARGE', 'REPORTED', $3, $4)
           ON CONFLICT (event_key) DO NOTHING`,
          [record.userId, record.costMicrousd, record.occurredAt, `skill-usage:${eventId}`],
        );
      }
    },
  };
}
