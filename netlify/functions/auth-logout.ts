import type { Config } from "@netlify/functions";
import { safeHandler } from "../../src/server/http/handler.js";
import {
  clearSessionCookie,
  csrfRequired,
  revokeSession,
  verifyCsrfToken,
} from "../../src/server/auth/session.js";
import {
  fail,
  jsonResponse,
  newRequestId,
  requireSession,
} from "../../src/server/http/handler.js";
import { successBody } from "../../src/shared/contracts/api.js";

/** POST /api/auth/logout — revokes the current session and clears the cookie. */
export default safeHandler("/api/auth/logout", async (req: Request): Promise<Response> => {
  const requestId = newRequestId();
  if (req.method !== "POST") {
    return fail(405, "METHOD_NOT_ALLOWED", "POST required", false, requestId);
  }
  const auth = await requireSession(req, requestId);
  if ("response" in auth) return auth.response;
  const { rt, session } = auth.authed;
  if (
    csrfRequired(req.method) &&
    !verifyCsrfToken(
      rt.config.sessionSecret ?? "",
      session.id,
      req.headers.get("x-csrf-token"),
    )
  ) {
    return fail(403, "CSRF_INVALID", "CSRF token missing or invalid", false, requestId);
  }
  await revokeSession(rt.sessions, session, Date.now());
  return jsonResponse(200, successBody({ loggedOut: true }, requestId), {
    "set-cookie": clearSessionCookie(),
  });
});

export const config: Config = { path: "/api/auth/logout" };
