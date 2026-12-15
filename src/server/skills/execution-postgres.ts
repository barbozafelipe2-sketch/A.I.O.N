import { randomUUID } from "node:crypto";
import type { AuthPool } from "../auth/identity.js";
import {
  type HomologationEvidence,
  type SkillHomologationPort,
  type SkillUsagePort,
  type SkillUsageRecord,
} from "./execution.js";
import { getNativeContract } from "./native-contracts.js";
import { approvedContract } from "./native-contracts-runtime.js";

/**
 * Bind the homologation reader to an authenticated owner before constructing
 * the gate. Only the current, exact native code contract with its approval
 * audit event can grant permissions. Catalog-only skills remain ineligible.
 */
export function createPostgresSkillHomologation(pool: AuthPool, userId: string): SkillHomologationPort {
  return {
    async homologationFor(skillId: string) {
      const contract = getNativeContract(skillId);
      if (!contract) return null;
      const approval = await approvedContract(pool, userId, contract);
      if (!approval) return null;
      const evidence: HomologationEvidence = {
        status: "APPROVED",
        approvalRef: approval.approvalRef,
        grantedPermissions: contract.permissions,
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
