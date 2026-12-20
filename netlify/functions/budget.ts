import type { Config } from "@netlify/functions";
import { safeHandler } from "../../src/server/http/handler.js";
import {readPostgresBudget} from "../../src/server/budget/postgres-snapshot.js";
import { paidControlsPending } from "../../src/server/http/runtime.js";
import {
  fail,
  newRequestId,
  ok,
  requireSession,
} from "../../src/server/http/handler.js";

/** GET /api/v1/budget — limits, spent, reserved, remaining. No secrets. */
export default safeHandler("/api/v1/budget", async (req: Request): Promise<Response> => {
  const requestId = newRequestId();
  if (req.method !== "GET") {
    return fail(405, "METHOD_NOT_ALLOWED", "GET required", false, requestId);
  }
  const auth = await requireSession(req, requestId);
  if ("response" in auth) return auth.response;
  const { rt, principal } = auth.authed;
  if(rt.authPool)return ok(await readPostgresBudget(rt.authPool,principal.userId,rt.config.budget),requestId);
  if (paidControlsPending(rt)) return fail(503, "DEPENDENCY_UNAVAILABLE", "durable budget controls unavailable", true, requestId);
  const now = Date.now();
  const buckets = await rt.ledger.bucketSnapshot(principal.userId, null, now);
  const control = await rt.ledger.getControl(principal.userId);
  return ok(
    {
      dispatchEnabled: control.dispatchEnabled,
      controlEpoch: control.controlEpoch,
      enforceLimits: rt.config.budget.enforceLimits !== false,
      buckets: buckets.map((b) => ({
        scope: b.scope,
        bucketKey: b.bucketKey,
        limitMicrousd: b.limitMicrousd,
        reservedMicrousd: b.reservedMicrousd,
        spentMicrousd: b.spentMicrousd,
        remainingMicrousd: b.limitMicrousd - b.reservedMicrousd - b.spentMicrousd,
      })),
    },
    requestId,
  );
});

export const config: Config = { path: "/api/v1/budget" };
