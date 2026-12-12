import { afterEach, describe, expect, it, vi } from "vitest";
import { safeHandler } from "../../src/server/http/handler.js";
import capabilities from "../../netlify/functions/capabilities.js";
import budget from "../../netlify/functions/budget.js";
import session from "../../netlify/functions/session.js";
import logout from "../../netlify/functions/auth-logout.js";
import dispatch from "../../netlify/functions/control-dispatch.js";
import googleStart from "../../netlify/functions/auth-google-start.js";
import googleCallback from "../../netlify/functions/auth-google-callback.js";
import health from "../../netlify/functions/health.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("HTTP error boundary", () => {
  const cases = [
    ["GET", "/api/v1/capabilities", capabilities],
    ["GET", "/api/v1/budget", budget],
    ["GET", "/api/session", session],
    ["POST", "/api/auth/logout", logout],
    ["POST", "/api/v1/control/dispatch", dispatch],
    ["GET", "/api/auth/google/start", googleStart],
    ["GET", "/api/auth/google/callback", googleCallback],
  ] as const;
  for (const [method, path, handle] of cases) {
    for (const origin of [undefined, "not-a-url", "http://example.test"]) {
      it(`${method} ${path} fails closed for invalid origin ${origin}`, async () => {
        vi.stubEnv("APP_ENV", "production");
        vi.stubEnv("APP_ORIGIN", origin);
        const res = await handle(new Request("https://example.test" + path, {
          method, headers: { cookie: "aion_session=forged" },
        }));
        expect(res.status).toBe(503);
        expect(res.headers.get("cache-control")).toBe("no-store");
        const body = await res.text();
        expect(JSON.parse(body).error.code).toBe("DEPENDENCY_UNAVAILABLE");
        expect(body).not.toMatch(/APP_ORIGIN|stack|\/var\/task|not-a-url|Configuration error/i);
      });
    }
  }
  it("keeps health public and rejects invalid methods first", async () => {
    vi.stubEnv("APP_ORIGIN", undefined);
    expect((await health(new Request("https://example.test/api/v1/health"))).status).toBe(200);
    expect((await capabilities(new Request("https://example.test/api/v1/capabilities", { method: "POST" }))).status).toBe(405);
  });
  for (const thrown of [new Error("secret-value /var/task/private.ts:9"), "secret-value"]) {
    it("sanitizes unexpected failures", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const handle = safeHandler("/test", async () => { throw thrown; });
      const res = await handle(new Request("https://example.test/test"));
      expect(res.status).toBe(500);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).not.toContain("secret-value");
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret-value");
    });
  }
});
