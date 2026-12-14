import { z } from "zod";
import {
  evaluateProactiveCandidate,
  type ProactiveCandidate,
  type ProactivityDecision,
  type ProactivityPreferences,
} from "./proactive-guard.js";

/**
 * Operational alerts (Fase 09, ponto 8 do backlog: "ligar métricas,
 * alertas e limites proativos"). Pure bridge between the mission metrics
 * summary (`mission-metrics.ts`) and the proactivity guard: it turns
 * threshold breaches into alert candidates and lets the guard decide —
 * dedupe, relevance, sub-budget and quiet window included. Nothing here
 * reads storage, calls a model or delivers; the notifications service is
 * the only consumer allowed to persist a DELIVER verdict.
 *
 * Limits are explicit inputs (no hidden defaults): a limit set to null
 * disables that alert. Costs are confirmed micro-USD only — when the
 * metrics total is unknown (missing coverage) no cost alert is invented.
 */

const unsigned = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const operationalLimitsSchema = z
  .object({
    /** Alert when the window's confirmed cost exceeds this (micro-USD). */
    costLimitMicrousd: unsigned.nullable(),
    /** Alert when failed missions in the window reach this count. */
    failedMissionLimit: unsigned.nullable(),
    /** Alert when the nearest-rank p95 latency exceeds this (ms). */
    p95LatencyLimitMs: unsigned.nullable(),
    /** Alert when any attempt stays UNCERTAIN in the window. */
    alertOnUncertainAttempts: z.boolean(),
  })
  .strict();

export type OperationalLimits = z.infer<typeof operationalLimitsSchema>;

export interface MetricsSummaryLike {
  window: { startMs: number; endMs: number };
  missions: { counted: number; failed: number; nearestRankP95Ms: number | null };
  attempts: { uncertain: number };
  confirmedCostMicrousd: { total: number | null; missingMissions: number };
}

export interface OperationalAlert {
  candidate: ProactiveCandidate;
  decision: ProactivityDecision;
  reasons: string[];
  /** Owner-facing text (pt-BR), built from the same numbers that
   *  triggered the alert — never from a model. */
  title: string;
  body: string;
}

function alertText(candidate: ProactiveCandidate, summary: MetricsSummaryLike): { title: string; body: string } {
  const segment = candidate.dedupeKey.split(":")[1];
  switch (segment) {
    case "cost":
      return {
        title: "Custo confirmado acima do limite",
        body: `Custo confirmado na janela: ${summary.confirmedCostMicrousd.total} micro-USD em ${summary.missions.counted} missões concluídas.`,
      };
    case "failures":
      return {
        title: "Missões falhando acima do limite",
        body: `${summary.missions.failed} missões falharam na janela, de ${summary.missions.counted} concluídas.`,
      };
    case "latency":
      return {
        title: "Latência p95 acima do limite",
        body: `p95 da janela: ${summary.missions.nearestRankP95Ms} ms (nearest-rank).`,
      };
    case "uncertain":
      return {
        title: "Tentativas com resultado incerto",
        body: `${summary.attempts.uncertain} tentativas ficaram UNCERTAIN na janela e pedem reconciliação.`,
      };
    default:
      return { title: "Alerta operacional", body: "Um limite operacional foi atingido na janela avaliada." };
  }
}

/** Stable per-window dedupe identity: the same breach in the same window
 *  is one alert, however many times evaluation runs. */
function dedupeKey(kind: string, summary: MetricsSummaryLike): string {
  return `ops:${kind}:${summary.window.startMs}:${summary.window.endMs}`;
}

export function buildOperationalCandidates(
  summary: MetricsSummaryLike,
  limits: OperationalLimits,
): ProactiveCandidate[] {
  const parsed = operationalLimitsSchema.parse(limits);
  const candidates: ProactiveCandidate[] = [];
  const base = { estimatedCostMicrousd: 0, preAuthorizedAction: false } as const;

  if (
    parsed.costLimitMicrousd !== null &&
    summary.confirmedCostMicrousd.total !== null &&
    summary.confirmedCostMicrousd.total > parsed.costLimitMicrousd
  ) {
    candidates.push({
      ...base,
      dedupeKey: dedupeKey("cost", summary),
      kind: "ALERT",
      relevance: 0.95,
      critical: true,
    });
  }
  if (parsed.failedMissionLimit !== null && summary.missions.failed >= parsed.failedMissionLimit && summary.missions.failed > 0) {
    candidates.push({
      ...base,
      dedupeKey: dedupeKey("failures", summary),
      kind: "ALERT",
      relevance: 0.9,
      critical: false,
    });
  }
  if (
    parsed.p95LatencyLimitMs !== null &&
    summary.missions.nearestRankP95Ms !== null &&
    summary.missions.nearestRankP95Ms > parsed.p95LatencyLimitMs
  ) {
    candidates.push({
      ...base,
      dedupeKey: dedupeKey("latency", summary),
      kind: "ALERT",
      relevance: 0.8,
      critical: false,
    });
  }
  if (parsed.alertOnUncertainAttempts && summary.attempts.uncertain > 0) {
    candidates.push({
      ...base,
      dedupeKey: dedupeKey("uncertain", summary),
      kind: "ALERT",
      relevance: 0.85,
      critical: false,
    });
  }
  return candidates;
}

export function evaluateOperationalAlerts(
  summary: MetricsSummaryLike,
  limits: OperationalLimits,
  prefs: ProactivityPreferences,
  seenDedupeKeys: ReadonlySet<string>,
  nowMs: number,
): OperationalAlert[] {
  return buildOperationalCandidates(summary, limits).map((candidate) => {
    const verdict = evaluateProactiveCandidate(candidate, prefs, seenDedupeKeys, nowMs);
    const text = alertText(candidate, summary);
    return { candidate, decision: verdict.decision, reasons: verdict.reasons, ...text };
  });
}
