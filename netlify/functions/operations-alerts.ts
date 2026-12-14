import type { Config } from "@netlify/functions";
import { fail, newRequestId, ok, requireSession, safeHandler } from "../../src/server/http/handler.js";
import { evaluateOwnerAlerts, opsLimitsFromEnv } from "../../src/server/operations/ops-alerts.js";

const base = "/api/v1/operations/alerts";

/** GET /api/v1/operations/alerts (Fase 09).
 *  Read-only evaluation of the owner's operational limits over the
 *  last 24h: thresholds come from the operator env (`AION_OPS_*`), an
 *  unset limit disables that alert, and the proactivity guard's
 *  decision is reported per candidate. This endpoint never delivers —
 *  persistence of DELIVER verdicts belongs to the sweep lane through
 *  the notifications service. Without the identity pool: 503. */
export function createOperationsAlertsHttp({ authenticate = requireSession } = {}) {
  return safeHandler(base, async (req: Request): Promise<Response> => {
    const requestId = newRequestId();
    const url = new URL(req.url);
    if (url.pathname !== base) return fail(404, "NOT_FOUND", "alerts not found", false, requestId);
    if (req.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "GET required", false, requestId);
    if (url.search) return fail(400, "INVALID_QUERY", "alerts query unavailable", false, requestId);
    const auth = await authenticate(req, requestId);
    if ("response" in auth) return auth.response;
    const { rt, principal } = auth.authed;
    if (!rt.authPool) {
      return fail(503, "ALERTS_STORAGE_UNAVAILABLE", "alerts storage unavailable", true, requestId);
    }
    const { summary, alerts } = await evaluateOwnerAlerts(rt.authPool, principal.userId, process.env, Date.now());
    return ok(
      {
        window: summary.window,
        limits: opsLimitsFromEnv(process.env),
        alerts: alerts.map((a) => ({
          dedupeKey: a.candidate.dedupeKey,
          decision: a.decision,
          reasons: a.reasons,
          critical: a.candidate.critical,
          title: a.title,
          body: a.body,
        })),
      },
      requestId,
      { "cache-control": "private, no-store" },
    );
  });
}

export default createOperationsAlertsHttp();
export const config: Config = { path: "/api/v1/operations/alerts" };
