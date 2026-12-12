import { randomUUID } from "node:crypto";
import { errorBody, successBody } from "../../shared/contracts/api.js";
import { securityHeaders } from "../observability/log.js";
import {
  parseSessionCookie,
  validateSession,
  type SessionRecord,
} from "../auth/session.js";
import { AuthzError } from "../security/authorize.js";
import { getRuntime, type Runtime } from "./runtime.js";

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
  const validation = await validateSession(rt.sessions, token, Date.now());
  if (!validation.ok) {
    return {
      response: fail(401, "UNAUTHENTICATED", "valid session required", false, requestId),
    };
  }
  const user = [...rt.users.values()].find((u) => u.id === validation.session.userId);
  if (!user || user.status !== "ACTIVE") {
    return {
      response: fail(401, "UNAUTHENTICATED", "valid session required", false, requestId),
    };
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
