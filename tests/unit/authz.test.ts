import { describe, expect, it } from "vitest";
import {
  AuthzError,
  authorizeToolCall,
  requireActivePrincipal,
  requireResourceOwner,
  scopedUserId,
  type ToolRegistration,
} from "@server/security/authorize.js";

const OWNER = { userId: "user_1", status: "ACTIVE" as const };

describe("resource authorization (F01-T06)", () => {
  it("cross-owner access is indistinguishable from absence (NOT_FOUND)", () => {
    expect(() =>
      requireResourceOwner(OWNER, { id: "res_1", userId: "user_2" }),
    ).toThrowError(expect.objectContaining({ code: "NOT_FOUND" }));
    expect(() => requireResourceOwner(OWNER, null)).toThrowError(
      expect.objectContaining({ code: "NOT_FOUND" }),
    );
    expect(requireResourceOwner(OWNER, { id: "res_1", userId: "user_1" }).id).toBe("res_1");
  });

  it("a body-supplied user id different from the session is refused", () => {
    expect(scopedUserId(OWNER, "user_1")).toBe("user_1");
    expect(scopedUserId(OWNER, undefined)).toBe("user_1");
    expect(() => scopedUserId(OWNER, "user_2")).toThrowError(AuthzError);
  });

  it("disabled or missing principals are rejected at the session gate", () => {
    expect(() => requireActivePrincipal(null)).toThrowError(
      expect.objectContaining({ code: "UNAUTHENTICATED" }),
    );
    expect(() =>
      requireActivePrincipal({ userId: "user_1", status: "DISABLED" }),
    ).toThrowError(expect.objectContaining({ code: "USER_DISABLED" }));
    expect(requireActivePrincipal(OWNER).userId).toBe("user_1");
  });
});

describe("tool authorization matrix (cap. 20.6.3)", () => {
  const tool = (risk: ToolRegistration["risk"], homologated = true): ToolRegistration => ({
    toolId: "tool.x",
    version: 1,
    risk,
    homologated,
  });
  const none = { hasRecordedApproval: false, hasRecentReauth: false };

  it("read-only and internal reversible tools pass when homologated", () => {
    expect(authorizeToolCall(tool("READ_ONLY"), none).allowed).toBe(true);
    expect(authorizeToolCall(tool("INTERNAL_REVERSIBLE"), none).allowed).toBe(true);
  });

  it("external writes need a recorded approval", () => {
    expect(authorizeToolCall(tool("EXTERNAL_WRITE"), none)).toMatchObject({
      allowed: false,
      reason: "APPROVAL_REQUIRED",
    });
    expect(
      authorizeToolCall(tool("EXTERNAL_WRITE"), { hasRecordedApproval: true, hasRecentReauth: false })
        .allowed,
    ).toBe(true);
  });

  it("high-risk needs approval AND recent reauthentication", () => {
    expect(
      authorizeToolCall(tool("HIGH_RISK"), { hasRecordedApproval: true, hasRecentReauth: false }),
    ).toMatchObject({ reason: "REAUTH_REQUIRED" });
    expect(
      authorizeToolCall(tool("HIGH_RISK"), { hasRecordedApproval: false, hasRecentReauth: true }),
    ).toMatchObject({ reason: "APPROVAL_REQUIRED" });
    expect(
      authorizeToolCall(tool("HIGH_RISK"), { hasRecordedApproval: true, hasRecentReauth: true })
        .allowed,
    ).toBe(true);
  });

  it("prohibited is always denied; non-homologated is unavailable, never faked", () => {
    expect(
      authorizeToolCall(tool("PROHIBITED"), { hasRecordedApproval: true, hasRecentReauth: true }),
    ).toMatchObject({ allowed: false, reason: "PROHIBITED" });
    expect(authorizeToolCall(tool("READ_ONLY", false), none)).toMatchObject({
      allowed: false,
      reason: "CAPABILITY_UNAVAILABLE",
    });
    expect(authorizeToolCall(null, none)).toMatchObject({ reason: "CAPABILITY_UNAVAILABLE" });
  });
});
