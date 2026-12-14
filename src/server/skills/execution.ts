import { createSkillRegistry, type SkillRecord } from "./registry.js";
import { selectForReview } from "./selection.js";

/**
 * Execution binding for the skill catalog (Fase 06): connects selection to a
 * task's authorized context and persists evidence of approval, minimal
 * permissions, utility and cost.
 *
 * Fail-closed by construction and by data:
 * - a skill is authorized only when an APPROVED homologation record exists
 *   for it (skill_versions, written by the human homologation flow) AND the
 *   permissions granted in that record cover every permission the task
 *   requests (minimal permissions: never more than requested);
 * - every decision — authorized or denied — is recorded through the usage
 *   port before any use, so a non-homologated skill stays disabled AND
 *   registered, exactly as the Blueprint requires;
 * - the catalog's 78 registered origins never activate a skill by
 *   themselves: registry metadata is an input, never an authorization.
 *
 * This module is the authorization gate, not an executor: it returns the
 * authorized skill set for a task; native controls remain the only
 * executors, and no skill content is loaded here.
 */

// Closed vocabulary of permissions a skill may ever hold. A requested or
// granted permission outside this list can never authorize anything.
export const SKILL_PERMISSIONS = [
  "context:read",
  "tasks:read",
  "tasks:write",
  "files:read",
  "files:write",
  "net:search",
  "budget:read",
  "audit:write",
] as const;
export type SkillPermission = (typeof SKILL_PERMISSIONS)[number];

const permissionSet: ReadonlySet<string> = new Set(SKILL_PERMISSIONS);
export function isSkillPermission(value: string): value is SkillPermission {
  return permissionSet.has(value);
}

export type HomologationEvidence = Readonly<{
  status: "APPROVED";
  approvalRef: string;
  grantedPermissions: readonly SkillPermission[];
}>;

export interface SkillHomologationPort {
  /** Latest homologation evidence for a skill, or null when none exists. */
  homologationFor(skillId: string): Promise<HomologationEvidence | null>;
}

export type SkillDenialReason =
  | "UNKNOWN_SKILL"
  | "NOT_HOMOLOGATED"
  | "PERMISSION_NOT_GRANTED";

export type SkillUsageRecord = Readonly<{
  eventType: "SKILL_AUTHORIZED" | "SKILL_DENIED";
  userId: string;
  taskId: string;
  skillId: string;
  trigger: string;
  requestedPermissions: readonly SkillPermission[];
  grantedPermissions: readonly SkillPermission[];
  approvalRef: string | null;
  denialReason: SkillDenialReason | null;
  /** Caller-measured utility of the selection for this task (0..1), if any. */
  utility: number | null;
  /** Caller-measured cost attributed to this skill use, in microusd. */
  costMicrousd: number;
  occurredAt: Date;
}>;

export interface SkillUsagePort {
  recordUsage(record: SkillUsageRecord): Promise<void>;
}

export type SkillDecision = Readonly<{
  skillId: string;
  authorized: boolean;
  denialReason: SkillDenialReason | null;
  grantedPermissions: readonly SkillPermission[];
  approvalRef: string | null;
}>;

export type TaskSkillBinding = Readonly<{
  decisions: readonly SkillDecision[];
  /** Only these skills may be used by the task, with these permissions. */
  authorized: readonly Readonly<{
    record: SkillRecord;
    grantedPermissions: readonly SkillPermission[];
    approvalRef: string;
  }>[];
}>;

export interface BindTaskSkillsInput {
  userId: string;
  taskId: string;
  trigger: Parameters<typeof selectForReview>[0];
  explicit?: readonly string[];
  requestedPermissions: readonly SkillPermission[];
  utility?: number | null;
  costMicrousd?: number;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createSkillExecutionGate(deps: {
  homologation: SkillHomologationPort;
  usage: SkillUsagePort;
  registry?: ReturnType<typeof createSkillRegistry>;
  now?: () => Date;
}) {
  const registry = deps.registry ?? createSkillRegistry();
  const now = deps.now ?? (() => new Date());

  async function bindTaskSkills(input: BindTaskSkillsInput): Promise<TaskSkillBinding> {
    if (!uuidPattern.test(input.userId) || !uuidPattern.test(input.taskId)) {
      throw Error("SKILL_BINDING_SCOPE_INVALID");
    }
    const requested = [...new Set(input.requestedPermissions)];
    if (requested.some((p) => !isSkillPermission(p))) throw Error("SKILL_PERMISSION_UNKNOWN");
    const costMicrousd = input.costMicrousd ?? 0;
    if (!Number.isSafeInteger(costMicrousd) || costMicrousd < 0) throw Error("SKILL_COST_INVALID");
    const utility = input.utility ?? null;
    if (utility !== null && (!Number.isFinite(utility) || utility < 0 || utility > 1)) {
      throw Error("SKILL_UTILITY_INVALID");
    }

    const { records, missingIds } = selectForReview(input.trigger, input.explicit ?? []);
    // Ids selection could not resolve are decided too, so the record shows
    // the refusal instead of silently dropping the request.
    const requestedIds = [...records.map((r) => r.id), ...missingIds];

    const decisions: SkillDecision[] = [];
    const authorized: TaskSkillBinding["authorized"][number][] = [];
    for (const skillId of requestedIds) {
      const record = registry.get(skillId);
      let decision: SkillDecision;
      if (!record) {
        decision = { skillId, authorized: false, denialReason: "UNKNOWN_SKILL", grantedPermissions: [], approvalRef: null };
      } else {
        const evidence = await deps.homologation.homologationFor(skillId);
        if (!evidence) {
          decision = { skillId, authorized: false, denialReason: "NOT_HOMOLOGATED", grantedPermissions: [], approvalRef: null };
        } else {
          const granted = evidence.grantedPermissions.filter(isSkillPermission);
          const missing = requested.filter((p) => !granted.includes(p));
          if (missing.length > 0) {
            decision = { skillId, authorized: false, denialReason: "PERMISSION_NOT_GRANTED", grantedPermissions: granted, approvalRef: evidence.approvalRef };
          } else {
            // Minimal permissions: the task receives only what it requested,
            // even when the homologation granted a wider set.
            decision = { skillId, authorized: true, denialReason: null, grantedPermissions: requested, approvalRef: evidence.approvalRef };
            authorized.push({ record, grantedPermissions: requested, approvalRef: evidence.approvalRef });
          }
        }
      }
      decisions.push(decision);
      await deps.usage.recordUsage({
        eventType: decision.authorized ? "SKILL_AUTHORIZED" : "SKILL_DENIED",
        userId: input.userId,
        taskId: input.taskId,
        skillId,
        trigger: input.trigger,
        requestedPermissions: requested,
        grantedPermissions: decision.grantedPermissions,
        approvalRef: decision.approvalRef,
        denialReason: decision.denialReason,
        utility,
        // Cost is attributed only to an authorized use; a denial costs the
        // gate nothing beyond its own record.
        costMicrousd: decision.authorized ? costMicrousd : 0,
        occurredAt: now(),
      });
    }
    return Object.freeze({ decisions: Object.freeze(decisions), authorized: Object.freeze(authorized) });
  }

  return Object.freeze({ bindTaskSkills });
}
