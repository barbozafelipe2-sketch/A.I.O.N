import type { Config } from "@netlify/functions";
import { fail, newRequestId, ok, requireSession, safeHandler } from "../../src/server/http/handler.js";
import { readMissionMetrics } from "../../src/server/operations/metrics-reader.js";

const base = "/api/v1/operations/metrics";

/** GET /api/v1/operations/metrics?windowHours=24 (Fase 09).
 *  Owner-only read over the durable pool: the mission metrics
 *  projection fed by `metrics-reader.ts`. Unknown quantities (tokens,
 *  uncovered cost) are reported as null by the projection — never as
 *  zero. Without the identity pool the endpoint answers 503 instead of
 *  inventing an in-memory summary. Window is bounded to 1..168 hours. */
export function createOperationsMetricsHttp({ authenticate = requireSession } = {}) {
  return safeHandler(base, async (req: Request): Promise<Response> => {
    const requestId = newRequestId();
    const url = new URL(req.url);
    if (url.pathname !== base) return fail(404, "NOT_FOUND", "metrics not found", false, requestId);
    if (req.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "GET required", false, requestId);
    const auth = await authenticate(req, requestId);
    if ("response" in auth) return auth.response;
    const { rt, principal } = auth.authed;
    if (!rt.authPool) {
      return fail(503, "METRICS_STORAGE_UNAVAILABLE", "metrics storage unavailable", true, requestId);
    }
    const raw = url.searchParams.get("windowHours");
    const windowHours = raw === null ? 24 : Number(raw);
    if (
      [...url.searchParams.keys()].some((k) => k !== "windowHours") ||
      !Number.isSafeInteger(windowHours) || windowHours < 1 || windowHours > 168
    ) {
      return fail(400, "INVALID_QUERY", "metrics query unavailable", false, requestId);
    }
    const now = Date.now();
    const summary = await readMissionMetrics(rt.authPool, principal.userId, now - windowHours * 3_600_000, now);
    return ok(summary, requestId, { "cache-control": "private, no-store" });
  });
}

export default createOperationsMetricsHttp();
export const config: Config = { path: "/api/v1/operations/metrics" };
