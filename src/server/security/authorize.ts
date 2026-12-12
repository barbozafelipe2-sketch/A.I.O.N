/**
 * Deterministic server-side authorization (Blueprint 1.0, cap. 20.6.3).
 *
 * The user_id of every operation is derived from the validated session —
 * never from the request body. Cross-owner access is answered as NOT_FOUND
 * (404), so the existence of another user's resource is not leaked.
 */

export type AuthzDenial = "UNAUTHENTICATED" | "USER_DISABLED" | "NOT_FOUND" | "FORBIDDEN";

export class AuthzError extends Error {
  constructor(
    public readonly code: AuthzDenial,
    message: string,
  ) {
    super(message);
    this.name = "AuthzError";
  }
}

export interface SessionPrincipal {
  userId: string;
  status: "ACTIVE" | "DISABLED";
}

/** requireSession + ACTIVE user gate. */
export function requireActivePrincipal(
  principal: SessionPrincipal | null,
): SessionPrincipal {
  if (!principal) throw new AuthzError("UNAUTHENTICATED", "valid session required");
  if (principal.status !== "ACTIVE") {
    throw new AuthzError("USER_DISABLED", "user is disabled");
  }
  return principal;
}

/**
 * requireResourceOwner: the resource must exist AND belong to the session
 * user. Both failures collapse into NOT_FOUND (IDOR-safe).
 */
export function requireResourceOwner<T extends { userId: string }>(
  principal: SessionPrincipal,
  resource: T | null | undefined,
): T {
  if (!resource || resource.userId !== principal.userId) {
    throw new AuthzError("NOT_FOUND", "resource not found");
  }
  return resource;
}

/**
 * Scopes a query to the session user. A client-supplied user id that differs
 * from the session's is rejected outright — the body never picks the owner.
 */
export function scopedUserId(
  principal: SessionPrincipal,
  requestedUserId: string | null | undefined,
): string {
  if (requestedUserId != null && requestedUserId !== principal.userId) {
    throw new AuthzError("NOT_FOUND", "resource not found");
  }
  return principal.userId;
}

export type ToolRiskCategory =
  | "READ_ONLY"
  | "INTERNAL_REVERSIBLE"
  | "EXTERNAL_WRITE"
  | "HIGH_RISK"
  | "PROHIBITED";

export interface ToolRegistration {
  toolId: string;
  version: number;
  risk: ToolRiskCategory;
  homologated: boolean;
}

/**
 * Tool gate (cap. 20.6.3): the risk category lives in code, never in a model
 * parameter. Non-homologated tools answer CAPABILITY_UNAVAILABLE; PROHIBITED
 * is always denied; EXTERNAL_WRITE/HIGH_RISK need a recorded approval.
 */
export function authorizeToolCall(
  tool: ToolRegistration | null | undefined,
  input: { hasRecordedApproval: boolean; hasRecentReauth: boolean },
): { allowed: true } | { allowed: false; reason: string } {
  if (!tool || !tool.homologated) {
    return { allowed: false, reason: "CAPABILITY_UNAVAILABLE" };
  }
  switch (tool.risk) {
    case "PROHIBITED":
      return { allowed: false, reason: "PROHIBITED" };
    case "READ_ONLY":
    case "INTERNAL_REVERSIBLE":
      return { allowed: true };
    case "EXTERNAL_WRITE":
      return input.hasRecordedApproval
        ? { allowed: true }
        : { allowed: false, reason: "APPROVAL_REQUIRED" };
    case "HIGH_RISK":
      if (!input.hasRecordedApproval) {
        return { allowed: false, reason: "APPROVAL_REQUIRED" };
      }
      if (!input.hasRecentReauth) {
        return { allowed: false, reason: "REAUTH_REQUIRED" };
      }
      return { allowed: true };
  }
}
