import { describe, expect, it } from "vitest";
import { capabilityStatus, loadServerConfig } from "@server/config/env.js";

const FULL_ENV: Record<string, string> = {
  APP_ENV: "test",
  APP_ORIGIN: "https://aion.example.test",
  DATABASE_URL: "postgres://fixture:fixture@localhost:5432/aion",
  OWNER_GOOGLE_SUB: "fixture-owner-sub-123",
  GOOGLE_CLIENT_ID: "fixture-client.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "fixture-secret-value",
  SESSION_SECRET: "fixture-session-secret-0123456789abcdef",
  OAUTH_ENCRYPTION_KEYS: "v1:Zm9v",
};

describe("loadServerConfig (F01-T10: fail-closed, redacted)", () => {
  it("loads a complete environment and marks google-login AVAILABLE", () => {
    const res = loadServerConfig(FULL_ENV);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(capabilityStatus(res.config, "google-login").status).toBe("AVAILABLE");
    expect(res.config.budget.dailyLimitMicrousd).toBe(5_000_000);
    expect(res.config.budget.monthlyLimitMicrousd).toBe(100_000_000);
    expect(res.config.budget.missionLimitMicrousd).toBe(2_000_000);
  });

  it("defaults production to accounting-only; explicit opt-in still enforces thresholds", () => {
    const production = {...FULL_ENV, APP_ENV: "production"};
    expect(loadServerConfig(production)).toMatchObject({ok:true,config:{budget:{enforceLimits:false}}});
    expect(loadServerConfig({...production,BUDGET_ENFORCE_LIMITS:"1"})).toMatchObject({ok:true,config:{budget:{enforceLimits:true}}});
    expect(loadServerConfig({...FULL_ENV,BUDGET_ENFORCE_LIMITS:"0"})).toMatchObject({ok:true,config:{budget:{enforceLimits:false}}});
    expect(loadServerConfig(FULL_ENV)).toMatchObject({ok:true,config:{budget:{enforceLimits:true}}});
    expect(loadServerConfig({...production,BUDGET_ENFORCE_LIMITS:"bad"}).ok).toBe(false);
  });

  it("blocks google-login when OWNER_GOOGLE_SUB is missing, naming only the variable", () => {
    const env = { ...FULL_ENV };
    delete env.OWNER_GOOGLE_SUB;
    const res = loadServerConfig(env);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const cap = capabilityStatus(res.config, "google-login");
    expect(cap.status).toBe("BLOCKED");
    expect(cap.missing).toContain("OWNER_GOOGLE_SUB");
  });

  it("never leaks values into errors", () => {
    const res = loadServerConfig({ ...FULL_ENV, APP_ENV: "production", APP_ORIGIN: "http://x.test" });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(JSON.stringify(res.error)).not.toContain("fixture-secret-value");
    expect(JSON.stringify(res.error)).not.toContain("fixture-session-secret");
  });

  it("rejects secret-named VITE_ variables outright", () => {
    const res = loadServerConfig({
      ...FULL_ENV,
      VITE_GOOGLE_CLIENT_SECRET: "fixture-secret-value",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.issues.join(" ")).toContain("VITE_GOOGLE_CLIENT_SECRET");
    expect(JSON.stringify(res.error)).not.toContain("fixture-secret-value");
  });

  it("requires HTTPS origin in production and forbids localhost there", () => {
    const http = loadServerConfig({ ...FULL_ENV, APP_ENV: "production", APP_ORIGIN: "http://aion.example.test" });
    expect(http.ok).toBe(false);
    const local = loadServerConfig({ ...FULL_ENV, APP_ENV: "production", APP_ORIGIN: "https://localhost:8443" });
    expect(local.ok).toBe(false);
  });

  it("allows http://localhost in the local environment", () => {
    const res = loadServerConfig({ ...FULL_ENV, APP_ENV: "local", APP_ORIGIN: "http://localhost:8888" });
    expect(res.ok).toBe(true);
  });
});

describe("canonical origins and secret aliases", () => {
  it.each(["https://aion.example.test", "https://aion.example.test/"])(
    "normalizes %s to an HTTP origin",
    (origin) => {
      const result = loadServerConfig({ ...FULL_ENV, APP_ORIGIN: origin });
      expect(result).toMatchObject({ ok: true, config: { appOrigin: "https://aion.example.test" } });
    },
  );

  it.each(["https://aion.example.test/login", "https://aion.example.test/?",
    "https://aion.example.test/#", "https://aion.example.test/?fixture=1",
    "https://account:fixture@aion.example.test", "ftp://aion.example.test"])(
    "rejects non-origin URL %s",
    (origin) => expect(loadServerConfig({ ...FULL_ENV, APP_ORIGIN: origin }).ok).toBe(false),
  );

  it.each(["VITE_AWL_API_KEY", "VITE_DATABASE_URL"])("rejects %s without echoing its value", (key) => {
    const result = loadServerConfig({ ...FULL_ENV, [key]: "fixture-redaction-marker" });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("fixture-redaction-marker");
  });
});
