import type { Config } from "@netlify/functions";
import { safeHandler } from "../../src/server/http/handler.js";
import { capabilityReport } from "../../src/server/observability/capabilities.js";
import {
  fail,
  newRequestId,
  ok,
  requireSession,
} from "../../src/server/http/handler.js";

/** GET /api/v1/capabilities — authenticated, honest capability states. */
export default safeHandler("/api/v1/capabilities", async (req: Request): Promise<Response> => {
  const requestId = newRequestId();
  if (req.method !== "GET") {
    return fail(405, "METHOD_NOT_ALLOWED", "GET required", false, requestId);
  }
  const auth = await requireSession(req, requestId);
  if ("response" in auth) return auth.response;
  return ok(
    { capabilities: capabilityReport(auth.authed.rt.config, Date.now(), Boolean(auth.authed.rt.authPool)) },
    requestId,
  );
});

export const config: Config = { path: "/api/v1/capabilities" };
