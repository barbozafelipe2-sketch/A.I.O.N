import { randomUUID } from "node:crypto";
import { errorBody, successBody } from "../../shared/contracts/api.js";
import { logEvent, securityHeaders } from "../observability/log.js";
import {
  parseSessionCookie,
  refreshActiveSession,
  validateSession,
  type SessionRecord,
} from "../auth/session.js";
import { AuthzError } from "../security/authorize.js";
import { getRuntime, RuntimeConfigError, durableWiringPending, lookupSessionUser, type Runtime } from "./runtime.js";

/** Thin transport helpers for Netlify Functions: authenticate, validate,
 *  delegate to a service, map the response. No business rules live here. */

export function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...securityHeaders(),
      ...extraHeaders,
    },
  });
}

export function ok<T>(data: T, requestId: string, headers?: Record<string, string>): Response {
  return jsonResponse(200, successBody(data, requestId), headers);
}

export function fail(
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  requestId: string,
): Response {
  return jsonResponse(status, errorBody(code, message, retryable, requestId));
}

export function newRequestId(): string {
  return randomUUID();
}

/** Last-resort boundary: never expose thrown values, stack traces or paths. */
export function safeHandler(
  route: string,
  handler: (req: Request) => Promise<Response>,
): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    try {
      return await handler(req);
    } catch (err) {
      const requestId = newRequestId();
      const invalid = err instanceof RuntimeConfigError;
      logEvent({
        requestId,
        event: "handler.failure",
        route,
        outcome: "fail_closed",
        errorCode: invalid ? "CONFIG_INVALID" : "INTERNAL",
      });
      return invalid
        ? fail(503, "DEPENDENCY_UNAVAILABLE", "service is not available in this environment", true, requestId)
        : fail(500, "INTERNAL", "internal error", false, requestId);
    }
  };
}

export interface AuthedRequest {
  rt: Runtime;
  principal: { userId: string; status: "ACTIVE" | "DISABLED" };
  session: SessionRecord;
}

export async function requireSession(
  req: Request,
  requestId: string,
): Promise<{ authed: AuthedRequest } | { response: Response }> {
  const rt = getRuntime();
  const token = parseSessionCookie(req.headers.get("cookie"));
  if (token && durableWiringPending(rt)) {
    return { response: fail(503, "DEPENDENCY_UNAVAILABLE", "identity store unavailable", true, requestId) };
  }
  const validation = await validateSession(rt.sessions, token, Date.now());
  if (!validation.ok) {
    return {
      response: fail(401, "UNAUTHENTICATED", "valid session required", false, requestId),
    };
  }
  const user = await lookupSessionUser(rt, validation.session.userId);
  if (!user || user.status !== "ACTIVE") {
    return {
      response: fail(401, "UNAUTHENTICATED", "valid session required", false, requestId),
    };
  }
  if (!await refreshActiveSession(rt.sessions, validation.session, Date.now())) {
    return { response: fail(401, "UNAUTHENTICATED", "valid session required", false, requestId) };
  }
  return {
    authed: {
      rt,
      principal: { userId: user.id, status: user.status },
      session: validation.session,
    },
  };
}

export function mapAuthzError(err: unknown, requestId: string): Response | null {
  if (err instanceof AuthzError) {
    const status =
      err.code === "UNAUTHENTICATED" ? 401 : err.code === "NOT_FOUND" ? 404 : 403;
    return fail(status, err.code, err.message, false, requestId);
  }
  return null;
}
