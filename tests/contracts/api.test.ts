import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  errorBody,
  errorBodySchema,
  successBody,
} from "@shared/contracts/api.js";
import { capabilityReport } from "@server/observability/capabilities.js";
import { loadServerConfig } from "@server/config/env.js";

describe("API envelope (cap. 20.6.5)", () => {
  it("success and error bodies follow the contract shape", () => {
    const okRes = successBody({ a: 1 }, "req-1");
    expect(okRes).toEqual({ data: { a: 1 }, requestId: "req-1" });
    const err = errorBody("VALIDATION", "bad input", false, "req-2");
    expect(errorBodySchema.safeParse(err).success).toBe(true);
    expect(err.error.code).toBe("VALIDATION");
  });
});

describe("capability honesty (F01-T12)", () => {
  it("model slots and durable execution are UNAVAILABLE in Fase 01 even when IDs are set", () => {
    const res = loadServerConfig({
      APP_ENV: "test",
      APP_ORIGIN: "https://aion.example.test",
      DATABASE_URL: "postgres://fixture:fixture@localhost:5432/aion",
      OWNER_GOOGLE_SUB: "fixture-owner-sub-123",
      GOOGLE_CLIENT_ID: "fixture-client.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "fixture-secret-value",
      SESSION_SECRET: "fixture-session-secret-0123456789abcdef",
      OAUTH_ENCRYPTION_KEYS: "v1:Zm9v",
      MODEL_BRAIN_ID: "some-model-id",
      MODEL_CODER_ID: "some-coder-id",
      MODEL_IMAGE_ID: "some-image-id",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const report = capabilityReport(res.config, Date.now());
    const byName = Object.fromEntries(report.map((c) => [c.name, c.status]));
    expect(byName["model-brain"]).toBe("UNAVAILABLE");
    expect(byName["model-coder"]).toBe("UNAVAILABLE");
    expect(byName["model-image"]).toBe("UNAVAILABLE");
    expect(byName["durable-execution"]).toBe("UNAVAILABLE");
    // Configuration alone must not advertise remote login as operational.
    expect(byName["google-login"]).toBe("UNAVAILABLE");
    const configured=capabilityReport(res.config, Date.now(), true);
    const ready = Object.fromEntries(configured.map((c) => [c.name, c.status]));
    expect(ready["google-login"]).toBe("DEGRADED");
    expect(configured.find(c=>c.name==="google-login")?.reason).toMatch(/not verified/);
    expect(JSON.stringify(configured)).not.toContain("fixture-session-secret");
    expect(ready["model-brain"]).toBe("UNAVAILABLE");
    expect(ready["durable-execution"]).toBe("UNAVAILABLE");
  });
});

describe("frontend/server boundary", () => {
  it("browser code never imports server modules", () => {
    for (const file of ["../../src/App.tsx", "../../src/main.tsx"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source).not.toContain("@server/");
      expect(source).not.toContain("src/server");
      expect(source).not.toContain("SESSION_SECRET");
      expect(source).not.toContain("GOOGLE_CLIENT_SECRET");
    }
  });
});
