import type { Config } from "@netlify/functions";
import { safeHandler } from "../../src/server/http/handler.js";
import { capabilityStatus } from "../../src/server/config/env.js";
import { startLoginFlow } from "../../src/server/auth/oidc.js";
import {
  durableWiringPending,
  getRuntime,
  googleOidcDeps,
} from "../../src/server/http/runtime.js";
import { fail, newRequestId } from "../../src/server/http/handler.js";
import { safeReturnPath, oidcStateCookie } from "../../src/server/auth/browser-flow.js";

/** GET /api/auth/google/start — begins the OIDC flow (state, nonce, PKCE). */
export default safeHandler("/api/auth/google/start", async (req: Request): Promise<Response> => {
  const requestId = newRequestId();
  if (req.method !== "GET") {
    return fail(405, "METHOD_NOT_ALLOWED", "GET required", false, requestId);
  }
  const rt = getRuntime();
  const cap = capabilityStatus(rt.config, "google-login");
  if (cap.status !== "AVAILABLE") {
    return fail(
      503,
      "DEPENDENCY_UNAVAILABLE",
      "google login is blocked: required configuration is missing",
      true,
      requestId,
    );
  }
  if (durableWiringPending(rt)) {
    return fail(
      503,
      "DEPENDENCY_UNAVAILABLE",
      "identity store wiring is pending Fase 00 database homologation",
      true,
      requestId,
    );
  }
  const returnPathParam = new URL(req.url).searchParams.get("return") ?? "/";
  const returnPath = safeReturnPath(returnPathParam, rt.config.appOrigin);
  const { authorizeUrl } = await startLoginFlow(googleOidcDeps(rt), returnPath);
  return new Response(null, {
    status: 302,
    headers: { location: authorizeUrl, "cache-control": "no-store", "referrer-policy": "no-referrer",
      "set-cookie": oidcStateCookie(new URL(authorizeUrl).searchParams.get("state") ?? "") },
  });
});

// Throttle new sign-in attempts at Netlify, before creating durable OIDC state.
// This intentionally does not limit chat requests or the OAuth callback.
export const config: Config = {
  path: "/api/auth/google/start",
  rateLimit: { action: "rate_limit", aggregateBy: ["ip", "domain"], windowLimit: 20, windowSize: 60 },
};
