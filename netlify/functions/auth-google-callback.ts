import type { Config } from "@netlify/functions";
import { safeHandler } from "../../src/server/http/handler.js";
import { capabilityStatus } from "../../src/server/config/env.js";
import { completeLoginFlow, LoginError } from "../../src/server/auth/oidc.js";
import { OwnerDenied } from "../../src/server/auth/identity.js";
import { parseSessionCookie } from "../../src/server/auth/session.js";
import { safeReturnPath, matchesOidcState, clearOidcStateCookie } from "../../src/server/auth/browser-flow.js";
import {
  durableWiringPending,
  finishOwnerLogin,
  getRuntime,
  googleOidcDeps,
} from "../../src/server/http/runtime.js";
import { fail, newRequestId } from "../../src/server/http/handler.js";

/**
 * GET /api/auth/google/callback — consumes the single-use state, verifies
 * the ID token, enforces the owner allowlist, rotates sessions and issues
 * the session cookie. OIDC callbacks use state/nonce instead of CSRF.
 */
export default safeHandler("/api/auth/google/callback", async (req: Request): Promise<Response> => {
  const requestId = newRequestId();
  if (req.method !== "GET") {
    return fail(405, "METHOD_NOT_ALLOWED", "GET required", false, requestId);
  }
  const rt = getRuntime();
  const cap = capabilityStatus(rt.config, "google-login");
  if (cap.status !== "AVAILABLE" || durableWiringPending(rt)) {
    return fail(
      503,
      "DEPENDENCY_UNAVAILABLE",
      "google login is not available in this environment",
      true,
      requestId,
    );
  }
  const url = new URL(req.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  if (!matchesOidcState(req.headers.get("cookie"), state)) return fail(401, "STATE_INVALID", "login refused", false, requestId);
  try {
    const identity = await completeLoginFlow(googleOidcDeps(rt), { state, code });
    const created = await finishOwnerLogin(rt, {
      issuer: identity.issuer, sub: identity.subject,
      ...(identity.email ? { email: identity.email } : {}),
      ...(identity.authenticatedAt !== undefined ? { authenticatedAt: identity.authenticatedAt } : {}),
    }, Date.now(), parseSessionCookie(req.headers.get("cookie")));
    const headers = new Headers({
      location: safeReturnPath(identity.returnPath, rt.config.appOrigin),
      "cache-control": "no-store", "referrer-policy": "no-referrer",
    });
    headers.append("set-cookie", created.cookie);
    headers.append("set-cookie", clearOidcStateCookie());
    return new Response(null, {status:302,headers});
  } catch (err) {
    if (err instanceof OwnerDenied) return fail(403, "NOT_ALLOWLISTED", "login refused", false, requestId);
    if (err instanceof LoginError) {
      const status = err.code === "NOT_ALLOWLISTED" ? 403 : 401;
      return fail(status, err.code, "login refused", false, requestId);
    }
    return fail(500, "INTERNAL", "login failed", true, requestId);
  }
});

export const config: Config = { path: "/api/auth/google/callback" };
