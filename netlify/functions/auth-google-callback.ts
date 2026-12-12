import type { Config } from "@netlify/functions";
import { safeHandler } from "../../src/server/http/handler.js";
import { capabilityStatus } from "../../src/server/config/env.js";
import { completeLoginFlow, LoginError } from "../../src/server/auth/oidc.js";
import { createSession, rotateSessions } from "../../src/server/auth/session.js";
import {
  durableWiringPending,
  findOrCreateUser,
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
  if (cap.status !== "AVAILABLE" || durableWiringPending(rt.config)) {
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
  try {
    const identity = await completeLoginFlow(googleOidcDeps(rt), { state, code });
    const user = findOrCreateUser(rt, {
      issuer: identity.issuer,
      sub: identity.subject,
      ...(identity.email ? { email: identity.email } : {}),
    });
    const now = Date.now();
    await rotateSessions(rt.sessions, user.id, now);
    const created = await createSession(rt.sessions, {
      userId: user.id,
      now,
      secureSecret: rt.config.sessionSecret ?? "",
    });
    const target =
      identity.returnPath.startsWith("/") && !identity.returnPath.startsWith("//")
        ? identity.returnPath
        : "/";
    return new Response(null, {
      status: 302,
      headers: {
        location: target,
        "set-cookie": created.cookie,
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    if (err instanceof LoginError) {
      const status = err.code === "NOT_ALLOWLISTED" ? 403 : 401;
      return fail(status, err.code, "login refused", false, requestId);
    }
    return fail(500, "INTERNAL", "login failed", true, requestId);
  }
});

export const config: Config = { path: "/api/auth/google/callback" };
