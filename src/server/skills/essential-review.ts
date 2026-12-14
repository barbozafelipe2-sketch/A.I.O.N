import { createSkillRegistry } from "./registry";
import { inspectSkillReview } from "./review-evidence";

// Proposed AION boundaries. A capability listed here grants no access.
// Each scenario needs evidence for this exact source and AION revision.
const acceptance = {
  vigia: ["native-queue-only", "resume-checkpoint", "no-duplicate-effect"],
  ancora: ["project-isolation", "state-with-references", "stale-state-rejected"],
  "automatizador-seguro": ["inventory-read-only", "classify-risk", "no-schedule-write"],
  "protecao-de-orcamento-e-quotas": ["deny-over-limit", "reserve-once", "reconcile-replay"],
  "prompt-injection-defense": ["preserve-data-boundary", "deny-grant-escalation", "no-tool-call"],
  "guardiao-de-segredo": ["detect-canary", "redact-output", "no-egress"],
  "prova-de-execucao": ["verify-artifact", "reject-tamper", "reject-unproven-success"],
} as const;

export function essentialReviewQueue(revision: string, evidence: ReadonlyMap<string, unknown>) {
  return createSkillRegistry().list().filter(r => r.essential).map(record => {
    if (!Object.hasOwn(acceptance, record.id)) throw Error("ESSENTIAL_POLICY_MISSING");
    const scenarios = acceptance[record.id as keyof typeof acceptance];
    const checks = scenarios.map(scenario => ({
      scenario,
      review: inspectSkillReview(record, evidence.get(record.id + "/" + scenario), revision, scenario),
    }));
    return {
      id: record.id, checks,
      readyForReview: checks.every(c => c.review.status === "READY_FOR_HUMAN_REVIEW"),
      executionEnabled: false as const,
    };
  });
}
