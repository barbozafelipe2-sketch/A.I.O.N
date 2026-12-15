import type { AuthPool } from "../auth/identity.js";
import { deliverOperationalAlerts, notificationsRepository } from "../notifications/notifications-service.js";
import { readMissionMetrics } from "./metrics-reader.js";
import { evaluateOperationalAlerts, type OperationalAlert, type OperationalLimits } from "./operational-alerts.js";
import type { ProactivityPreferences } from "./proactive-guard.js";

/**
 * Owner operational alerts, wired (Fase 09). The chain existed as pure
 * pieces with no hosted caller — metrics projection, threshold bridge,
 * proactivity guard, notification delivery. This module is the caller:
 * limits come from explicit operator env (a limit that is unset or
 * invalid DISABLES that alert; nothing is invented), preferences come
 * from the owner's settings row (timezone) plus the guard's documented
 * proposed defaults, and dedupe state is the owner's persisted
 * notifications, so a breach evaluated twice is delivered once.
 *
 * `evaluateOwnerAlerts` is read-only (the GET endpoint). The sweep lane
 * is the only delivery path, through `deliverOperationalAlerts`, which
 * persists DELIVER verdicts only.
 */

const nonNegativeInt = (raw: string | undefined): number | null => {
  const decimal = raw?.trim();
  if (!decimal || !/^[0-9]+$/.test(decimal)) return null;
  const value = Number(decimal);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
};

export function opsLimitsFromEnv(env: Record<string, string | undefined>): OperationalLimits {
  return {
    costLimitMicrousd: nonNegativeInt(env.AION_OPS_COST_LIMIT_MICROUSD),
    failedMissionLimit: nonNegativeInt(env.AION_OPS_FAILED_MISSION_LIMIT),
    p95LatencyLimitMs: nonNegativeInt(env.AION_OPS_P95_LATENCY_LIMIT_MS),
    alertOnUncertainAttempts: env.AION_OPS_ALERT_ON_UNCERTAIN === "1",
  };
}

export async function ownerProactivityPrefs(
  pool: Pick<AuthPool, "query">,
  user: string,
  env: Record<string, string | undefined>,
): Promise<ProactivityPreferences> {
  const { rows: [settings] } = await pool.query<{ timezone: string }>(
    "SELECT timezone FROM user_settings WHERE user_id = $1",
    [user],
  );
  return {
    timeZone: settings?.timezone ?? "America/New_York",
    // Proposed defaults recorded in proactive-guard.ts (PROPOSTA until
    // the owner confirms); alerts cost 0, so the sub-budget gate passes
    // on the explicit limit below rather than on an invented allowance.
    quietStartHour: 22,
    quietEndHour: 7,
    minRelevance: {},
    subBudgetLimitMicrousd: nonNegativeInt(env.AION_OPS_SUBBUDGET_LIMIT_MICROUSD) ?? 0,
    subBudgetSpentMicrousd: 0,
  };
}

export const OPS_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function evaluateOwnerAlerts(
  pool: AuthPool,
  user: string,
  env: Record<string, string | undefined>,
  nowMs: number,
  windowMs: number = OPS_ALERT_WINDOW_MS,
): Promise<{ summary: Awaited<ReturnType<typeof readMissionMetrics>>; alerts: OperationalAlert[] }> {
  const summary = await readMissionMetrics(pool, user, nowMs - windowMs, nowMs);
  const { rows } = await pool.query<{ dedupe_key: string }>(
    "SELECT dedupe_key FROM notifications WHERE user_id = $1 AND dedupe_key LIKE 'ops:%'",
    [user],
  );
  const alerts = evaluateOperationalAlerts(
    summary,
    opsLimitsFromEnv(env),
    await ownerProactivityPrefs(pool, user, env),
    new Set(rows.map((r) => r.dedupe_key)),
    nowMs,
  );
  return { summary, alerts };
}

/** Sweep delivery path: evaluate and persist the DELIVER verdicts. */
export async function deliverOwnerAlerts(
  pool: AuthPool,
  user: string,
  env: Record<string, string | undefined>,
  nowMs: number,
): Promise<number> {
  const { alerts } = await evaluateOwnerAlerts(pool, user, env, nowMs);
  return deliverOperationalAlerts(notificationsRepository(pool, user), alerts);
}
