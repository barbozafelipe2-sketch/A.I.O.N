import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sw = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
const register = readFileSync(
  new URL("../../src/features/pwa/register-service-worker.ts", import.meta.url),
  "utf8",
);
const main = readFileSync(new URL("../../src/main.tsx", import.meta.url), "utf8");

describe("service worker (Fase 08, cap. 20.1 FASE 08)", () => {
  it("never intercepts or caches API traffic (session and private data)", () => {
    expect(sw).toContain('url.pathname.startsWith("/api/")');
    expect(sw).toContain('request.method !== "GET"');
    expect(sw).toContain('url.pathname.startsWith("/.netlify/")');
  });

  it("uses a versioned shell cache and cleans older versions on activate", () => {
    expect(sw).toContain('const SHELL_CACHE = "aion-shell-release-__AION_RELEASE_CACHE__";');
    expect(sw).toContain("key !== SHELL_CACHE");
    expect(sw).toContain('addEventListener("activate"');
    expect(sw).toContain("caches.delete");
    expect(sw).toContain("/index.html");
    expect(sw).toContain("/manifest.webmanifest");
  });

  it("does not force updates: skipWaiting only on explicit page message", () => {
    expect(sw).toContain('event.data.type === "SKIP_WAITING"');
    const installBlock = sw.slice(
      sw.indexOf('addEventListener("install"'),
      sw.indexOf('addEventListener("activate"'),
    );
    expect(installBlock).not.toContain("skipWaiting");
  });

  it("registration is production-only and wired from main.tsx", () => {
    expect(register).toContain("import.meta.env.PROD");
    expect(register).toContain('register("/sw.js")');
    expect(main).toContain("registerServiceWorker");
  });
});
