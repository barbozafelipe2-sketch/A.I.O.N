import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Safe PWA update (Fase 08): the client must never swap the shell under
 * an active session. These static contracts pin the three guarantees:
 * a waiting worker is only ANNOUNCED, the swap happens only after the
 * user applies it (SKIP_WAITING), and the reload fires once and only
 * for an accepted update (first-install controllerchange must not loop).
 */
const source = readFileSync(
  new URL("../../src/features/pwa/register-service-worker.ts", import.meta.url),
  "utf8",
);
const sw = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");

describe("pwa safe update contract", () => {
  it("announces a waiting worker instead of forcing it", () => {
    expect(source).toContain("registration.waiting");
    expect(source).toContain("announceUpdate");
    expect(source).toContain("onServiceWorkerUpdate");
  });

  it("applies the update only through the explicit apply function", () => {
    expect(source).toContain("applyServiceWorkerUpdate");
    expect(source).toContain('postMessage({ type: "SKIP_WAITING" })');
    expect(sw).toContain('"SKIP_WAITING"');
    expect(sw).toContain("skipWaiting()");
  });

  it("reloads at most once and only after an accepted update", () => {
    expect(source).toContain("controllerchange");
    expect(source).toContain("if (!updateAccepted || reloading) return;");
    expect(source).toContain("reloading = true");
  });

  it("never registers outside production builds", () => {
    expect(source).toContain("import.meta.env.PROD");
  });
});
