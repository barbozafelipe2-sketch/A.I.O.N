import { afterEach, describe, expect, it } from "vitest";
import { consumeProduction, enqueueProduction, productionEventKey } from "../../src/server/artifacts/production-queue";
import type { AuthPool } from "../../src/server/auth/identity";

const user = "11111111-1111-4111-8111-111111111111";
const artifactId = "22222222-2222-4222-8222-222222222222";
const taskRef = "33333333-3333-4333-8333-333333333333";
const submission = { id: artifactId, taskRef, name: "relatorio.pdf", kind: "pdf" as const, source: "generate" as const, value: ["texto"] };

function fakePool(recorded: boolean) {
  const seen: { sql: string; params: unknown[] }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    seen.push({ sql, params });
    if (sql.includes("INSERT INTO outbox")) return { rows: recorded ? [{ id: "evt" }] : [] };
    return { rows: [] };
  };
  return { pool: { query } as unknown as AuthPool, seen };
}

const FLAG_KEYS = ["AION_F07_ARTIFACTS_ENABLED", "AION_F07_PRODUCTION_QUEUE_ENABLED", "AION_ROUTINE_SWEEP_ENABLED",
  "SITE_NAME", "AION_F04_PRIVATE_PILOT_ENABLED", "AION_F04_PILOT_SITE_ID", "AION_F04_PILOT_DATABASE_NAME"];
afterEach(() => { for (const k of FLAG_KEYS) delete process.env[k]; });

describe("production queue (Fase 07)", () => {
  it("derives a stable idempotency key from user, artifact and input", () => {
    const key = productionEventKey(user, submission);
    expect(key).toBe(productionEventKey(user, { ...submission }));
    expect(key.startsWith("F07P:" + user + ":" + artifactId + ":")).toBe(true);
    expect(productionEventKey(user, { ...submission, value: ["outro"] })).not.toBe(key);
  });

  it("records the event only when dispatch is enabled for the owner", async () => {
    const enabled = fakePool(true);
    await expect(enqueueProduction(enabled.pool, user, submission)).resolves.toBe(true);
    expect(enabled.seen[0]!.sql).toContain("'ARTIFACT_PRODUCE'");
    expect(enabled.seen[0]!.sql).toContain("dispatch_enabled");
    const disabled = fakePool(false);
    await expect(enqueueProduction(disabled.pool, user, submission)).resolves.toBe(false);
  });

  it("rejects payloads above the outbox cap before touching the pool", async () => {
    const { pool, seen } = fakePool(true);
    const huge = { ...submission, value: ["x".repeat(1_100_000)] };
    await expect(enqueueProduction(pool, user, huge)).rejects.toThrow("PRODUCE_PAYLOAD_TOO_LARGE");
    expect(seen).toEqual([]);
  });

  it("applies the outbox cap to serialized UTF-8 bytes, including multibyte text", async () => {
    const { pool, seen } = fakePool(true);
    const unicode = { ...submission, value: ["漢".repeat(340_000)] };
    const serialized = JSON.stringify({ submission: unicode });
    expect(serialized.length).toBeLessThan(1_000_000);
    expect(Buffer.byteLength(serialized, "utf8")).toBeGreaterThan(1_000_000);
    await expect(enqueueProduction(pool, user, unicode)).rejects.toThrow("PRODUCE_PAYLOAD_TOO_LARGE");
    expect(seen).toEqual([]);
  });

  it("does nothing while the queue flags are off", async () => {
    const { pool, seen } = fakePool(true);
    await expect(consumeProduction(pool, "owner-sub")).resolves.toBeUndefined();
    expect(seen).toEqual([]);
  });
});
