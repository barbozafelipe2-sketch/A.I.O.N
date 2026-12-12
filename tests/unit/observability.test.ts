import { describe, expect, it } from "vitest";
import { redact, securityHeaders } from "@server/observability/log.js";

describe("log redaction (cap. 20.6.7)", () => {
  it("strips credential-shaped fields at any depth and truncates long strings", () => {
    const out = redact({
      userId: "user_1",
      authorization: "Bearer abc",
      nested: { refreshToken: "xyz", note: "ok" },
      codeVerifier: "pkce",
      long: "x".repeat(900),
    }) as Record<string, unknown>;
    expect(out.authorization).toBe("[redacted]");
    expect((out.nested as Record<string, unknown>).refreshToken).toBe("[redacted]");
    expect((out.nested as Record<string, unknown>).note).toBe("ok");
    expect(out.codeVerifier).toBe("[redacted]");
    expect(String(out.long)).toContain("[truncated]");
    expect(String(out.long).startsWith("x".repeat(512))).toBe(true);
    expect(JSON.stringify(out)).not.toContain("Bearer abc");
  });

  it("security headers are the strict API set", () => {
    const headers = securityHeaders();
    expect(headers["cache-control"]).toBe("no-store");
    expect(headers["content-security-policy"]).toContain("default-src 'none'");
    expect(headers["x-content-type-options"]).toBe("nosniff");
  });
});
