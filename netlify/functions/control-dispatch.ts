import type { Config } from "@netlify/functions";
import { safeHandler } from "../../src/server/http/handler.js";
import { paidControlsPending } from "../../src/server/http/runtime.js";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import {composePlatformExecutor,hostedChatEnabled} from "../../src/server/queue/platform-executor.js";
import { z } from "zod";
import {
  hasRecentReauth,
  verifyCsrfToken,
} from "../../src/server/auth/session.js";
import {
  fail,
  newRequestId,
  ok,
  requireSession,
} from "../../src/server/http/handler.js";

const bodySchema = z
  .object({
    enabled: z.boolean(),
    reason: z.string().max(280).optional(),
    clientRequestId: z.string().min(1).max(128),
  })
  .strict();

/**
 * POST /api/v1/control/dispatch — the kill switch (cap. 20.6.4).
 * Disabling is immediate (session + CSRF only — a safety stop never waits).
 * Re-enabling additionally requires a recent reauthentication.
 */
export default safeHandler("/api/v1/control/dispatch", async (req: Request): Promise<Response> => {
  const requestId = newRequestId();
  if (req.method !== "POST") {
    return fail(405, "METHOD_NOT_ALLOWED", "POST required", false, requestId);
  }
  const auth = await requireSession(req, requestId);
  if ("response" in auth) return auth.response;
  const { rt, principal, session } = auth.authed;
  if (paidControlsPending(rt) && !rt.authPool) return fail(503, "DEPENDENCY_UNAVAILABLE", "durable budget controls unavailable", true, requestId);
  if (
    !verifyCsrfToken(
      rt.config.sessionSecret ?? "",
      session.id,
      req.headers.get("x-csrf-token"),
    )
  ) {
    return fail(403, "CSRF_INVALID", "CSRF token missing or invalid", false, requestId);
  }
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail(400, "SCHEMA_INVALID", "invalid request body", false, requestId);
  }
  const now = Date.now();
  if (parsed.data.enabled && !hasRecentReauth(session, now)) {
    return fail(
      403,
      "REAUTH_REQUIRED",
      "re-enabling dispatch requires a recent reauthentication",
      false,
      requestId,
    );
  }
  if(rt.authPool){
    // Explicit environment approval is additional to the owner's reauth and
    // request; config flags alone never flip the durable control.
    const permitted=parsed.data.enabled && (process.env.AION_PAID_DISPATCH_HOMOLOGATED==="1"||hostedChatEnabled()) &&
      Boolean(await composePlatformExecutor(rt,principal.userId));
    if(parsed.data.enabled&&!permitted)return fail(503,"DISPATCH_ACTIVATION_BLOCKED","paid dispatch not homologated",false,requestId);
    try{
      const result=await new PostgresControls(rt.authPool,rt.config.budget).setDispatch({
        userId:principal.userId,enabled:parsed.data.enabled,requestId:parsed.data.clientRequestId,reason:parsed.data.reason??null,enablePermitted:permitted,session});
      return ok(result,requestId);
    }catch(e){
      if(e instanceof Error&&e.message==="REAUTH_REQUIRED")return fail(403,e.message,"recent authentication required",false,requestId);
      if(e instanceof Error&&["IDEMPOTENCY_CONFLICT","RECONCILIATION_REQUIRED","DISPATCH_ACTIVATION_BLOCKED"].includes(e.message))return fail(409,e.message,"control change refused",false,requestId);
      throw e;
    }
  }
  const control = await rt.ledger.setDispatchEnabled(
    principal.userId,
    parsed.data.enabled,
    principal.userId,
    parsed.data.reason ?? null,
    now,
  );
  return ok(
    { dispatchEnabled: control.dispatchEnabled, controlEpoch: control.controlEpoch },
    requestId,
  );
});

export const config: Config = { path: "/api/v1/control/dispatch" };
