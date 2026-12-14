/**
 * Proactivity guard (Blueprint 1.0, cap. 18 + cap. 20.1 FASE 09).
 *
 * Pure decision contract for every proactive contact the AION initiates:
 * given a candidate event and the owner's confirmed preferences, decide
 * whether it may be delivered now, deferred (quiet window), dropped
 * (duplicate, low relevance, over the proactivity sub-budget) or held for
 * approval. Proactivity NEVER executes an external action on its own: a
 * mission proposal is a suggestion until the owner approves it, and this
 * guard is the code that keeps that distinction (cap. 18: "distinguir
 * sugestões de ações autorizadas").
 *
 * No model call, no I/O, no clock read: `now` is an input so the decision
 * is deterministic and testable. This module decides, it does not deliver:
 * `operational-alerts.ts` builds candidates from live metrics and the
 * notifications service delivers only the DELIVER verdicts in-app.
 */

export type ProactiveKind = "BRIEFING" | "ALERT" | "SUGGESTION" | "MISSION_PROPOSAL";

export interface ProactiveCandidate {
  /** Stable event identity, used for deduplication. */
  dedupeKey: string;
  kind: ProactiveKind;
  /** 0..1 relevance estimated by the producing routine (deterministic inputs only in Fase 09). */
  relevance: number;
  /** Estimated cost of producing/delivering this contact, micro-USD. */
  estimatedCostMicrousd: number;
  /** True only for effects the owner has already authorized as actions. */
  preAuthorizedAction: boolean;
  /** Critical alerts may cross the quiet window (cap. 18: critical alerts follow preferences). */
  critical: boolean;
}

export interface ProactivityPreferences {
  /** IANA timezone for the quiet window; Blueprint fixes America/New_York for the owner. */
  timeZone: string;
  /** Quiet window in local hours, [startHour, endHour); may wrap midnight. PROPOSTA until owner confirms. */
  quietStartHour: number;
  quietEndHour: number;
  /** Minimum relevance per kind; below it the candidate is dropped, never delivered. */
  minRelevance: Readonly<Partial<Record<ProactiveKind, number>>>;
  /** Proactivity sub-budget (cap. 18/19): separate slice of the daily budget. */
  subBudgetLimitMicrousd: number;
  subBudgetSpentMicrousd: number;
}

export type ProactivityDecision =
  | "DELIVER"
  | "DEFER_QUIET_WINDOW"
  | "DROP_DUPLICATE"
  | "DROP_LOW_RELEVANCE"
  | "DROP_OVER_SUBBUDGET"
  | "REQUIRE_APPROVAL";

export interface ProactivityVerdict {
  decision: ProactivityDecision;
  /** Machine-readable reasons, in evaluation order; never contains user content. */
  reasons: string[];
}

const DEFAULT_MIN_RELEVANCE = 0.5;

function localHour(timeZone: string, nowMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(nowMs));
  const hour = parts.find((p) => p.type === "hour")?.value ?? "0";
  return Number(hour) % 24;
}

export function inQuietWindow(prefs: ProactivityPreferences, nowMs: number): boolean {
  const { quietStartHour: start, quietEndHour: end } = prefs;
  if (start === end) return false;
  const hour = localHour(prefs.timeZone, nowMs);
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end; // wraps midnight, e.g. 22 -> 7
}

/**
 * Evaluate one candidate. `seenDedupeKeys` holds keys already delivered or
 * queued for the current dedupe horizon (the caller owns persistence).
 * Evaluation order is part of the contract: dedupe, relevance, approval,
 * sub-budget, quiet window.
 */
export function evaluateProactiveCandidate(
  candidate: ProactiveCandidate,
  prefs: ProactivityPreferences,
  seenDedupeKeys: ReadonlySet<string>,
  nowMs: number,
): ProactivityVerdict {
  const reasons: string[] = [];

  if (seenDedupeKeys.has(candidate.dedupeKey)) {
    return { decision: "DROP_DUPLICATE", reasons: ["dedupe-key-already-seen"] };
  }

  const threshold = prefs.minRelevance[candidate.kind] ?? DEFAULT_MIN_RELEVANCE;
  if (!(candidate.relevance >= threshold)) {
    reasons.push("relevance-below-threshold");
    return { decision: "DROP_LOW_RELEVANCE", reasons };
  }

  // A proposal that would cause an external effect is only a suggestion
  // until the owner approves it (cap. 18). Pre-authorized actions and pure
  // information (briefing/alert) do not need a fresh approval.
  if (candidate.kind === "MISSION_PROPOSAL" && !candidate.preAuthorizedAction) {
    reasons.push("proposal-requires-owner-approval");
    return { decision: "REQUIRE_APPROVAL", reasons };
  }

  // Fail closed on invalid budget inputs: a negative or non-finite cost
  // (or ledger figure) must never slip past the sub-budget check — with a
  // negative estimate, spent + cost stays under the limit and the contact
  // would DELIVER over budget (audit 2026-12-13, A-05).
  const budgetInputsValid =
    Number.isFinite(candidate.estimatedCostMicrousd) &&
    candidate.estimatedCostMicrousd >= 0 &&
    Number.isFinite(prefs.subBudgetSpentMicrousd) &&
    Number.isFinite(prefs.subBudgetLimitMicrousd);
  if (!budgetInputsValid) {
    reasons.push("invalid-budget-input");
    return { decision: "DROP_OVER_SUBBUDGET", reasons };
  }

  if (prefs.subBudgetSpentMicrousd + candidate.estimatedCostMicrousd > prefs.subBudgetLimitMicrousd) {
    reasons.push("proactivity-sub-budget-exceeded");
    return { decision: "DROP_OVER_SUBBUDGET", reasons };
  }

  if (inQuietWindow(prefs, nowMs) && !(candidate.kind === "ALERT" && candidate.critical)) {
    reasons.push("quiet-window");
    return { decision: "DEFER_QUIET_WINDOW", reasons };
  }

  reasons.push("ok");
  return { decision: "DELIVER", reasons };
}
