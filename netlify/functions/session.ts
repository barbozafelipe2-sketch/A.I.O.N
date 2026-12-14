import { searchConfig } from "../../src/server/integrations/search/transport.js";
import { exportEnabled, libraryEnabled } from "../../src/server/artifacts/flags.js";
import type { Config } from "@netlify/functions";
import { safeHandler } from "../../src/server/http/handler.js";
import { lookupSessionUser } from "../../src/server/http/runtime.js";
import { hasRecentReauth, issueCsrfToken, refreshActiveSession } from "../../src/server/auth/session.js";
import {
  fail,
  newRequestId,
  ok,
  requireSession,
} from "../../src/server/http/handler.js";

/** GET /api/session — minimal user, preferences state and a CSRF token.
 *  Never returns tokens or secrets. */
export default safeHandler("/api/session", async (req: Request): Promise<Response> => {
  const requestId = newRequestId();
  if (req.method !== "GET") {
    return fail(405, "METHOD_NOT_ALLOWED", "GET required", false, requestId);
  }
  const auth = await requireSession(req, requestId);
  if ("response" in auth) return auth.response;
  const { rt, session } = auth.authed;
  const now = Date.now();
  if (!await refreshActiveSession(rt.sessions, session, now))
    return fail(401, "UNAUTHENTICATED", "valid session required", false, requestId);
  const user = await lookupSessionUser(rt, session.userId);
  if (!user) return fail(401, "UNAUTHENTICATED", "valid session required", false, requestId);
  return ok(
    {
      user: { id: session.userId, email: user?.email ?? null },
      ...(rt.authPool&&process.env.AION_MISSION_PROOF_STATUS_ENABLED==="1"?{missionProofEnabled:true}:{}),
      ...(rt.authPool&&exportEnabled()?{exportEnabled:true}:{}),
      ...(rt.authPool&&libraryEnabled()?{libraryEnabled:true}:{}),
      ...(rt.authPool&&searchConfig(rt.config.modelBrainId)?{searchEnabled:true}:{}),
      reauth: { recent: hasRecentReauth(session, now) },
      csrfToken: issueCsrfToken(rt.config.sessionSecret ?? "", session.id),
    },
    requestId,
    {"cache-control":"private, no-store"},
  );
});

export const config: Config = { path: "/api/session" };
