import { describe, expect, it, vi } from "vitest";
import { capabilityAuthorizationId, createPostgresCapabilityGate } from "../../src/server/artifacts/capability-gate";
import type { AuthPool } from "../../src/server/auth/identity";

const owner = "11111111-1111-4111-8111-111111111111";
const operation = "22222222-2222-4222-8222-222222222222";
const paramsHash = "a".repeat(64);

/** In-memory audit_events: the deterministic event id is the one-use claim. */
function fakePool() {
  const events = new Map<string, { user_id: string | null; event_type: string; resource_id: string | null; safe_metadata: unknown }>();
  const appended: { event_type: string; resource_id: string | null; safe_metadata: unknown }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes("INSERT INTO audit_events") && sql.includes("ON CONFLICT")) {
      const [id, userId, resourceId, metadata] = params as [string, string, string, string];
      if (events.has(id)) return { rows: [] };
      events.set(id, { user_id: userId, event_type: "CAPABILITY_AUTHORIZED", resource_id: resourceId, safe_metadata: JSON.parse(metadata) });
      return { rows: [{ id }] };
    }
    if (sql.includes("SELECT user_id FROM audit_events")) {
      const row = events.get(params[0] as string);
      return { rows: row ? [{ user_id: row.user_id }] : [] };
    }
    if (sql.includes("INSERT INTO audit_events")) {
      const [_userId, eventType, resourceId, metadata] = params as [string | null, string, string, string];
      appended.push({ event_type: eventType, resource_id: resourceId, safe_metadata: JSON.parse(metadata) });
      return { rows: [] };
    }
    throw Error("unexpected query: " + sql.slice(0, 60));
  };
  return { pool: { query } as unknown as AuthPool, events, appended };
}

const binding = () => ({
  owner, operation, kind: "image" as const, paramsHash, ceiling: 1000, deadline: Date.now() + 60_000,
});

describe("postgres capability gate (Fase 07)", () => {
  it("derives a stable uuid-shaped authorization id per operation", () => {
    const id = capabilityAuthorizationId(operation);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(capabilityAuthorizationId(operation)).toBe(id);
    expect(capabilityAuthorizationId("33333333-3333-4333-8333-333333333333")).not.toBe(id);
  });

  it("authorizes exactly once per operation, across gate instances", async () => {
    const { pool, events } = fakePool();
    const first = createPostgresCapabilityGate(pool);
    const second = createPostgresCapabilityGate(pool);
    await expect(first.authorizeOnce(binding())).resolves.toBe(true);
    await expect(second.authorizeOnce(binding())).resolves.toBe(false);
    expect(events.size).toBe(1);
    const stored = [...events.values()][0]!;
    expect(stored.user_id).toBe(owner);
    expect(stored.safe_metadata).toMatchObject({ kind: "image", paramsHash, ceiling: 1000 });
  });

  it("denies malformed bindings and expired or over-long deadlines", async () => {
    const { pool, events } = fakePool();
    const gate = createPostgresCapabilityGate(pool);
    const now = Date.UTC(2026, 0, 1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await expect(gate.authorizeOnce({ ...binding(), paramsHash: "nope" })).resolves.toBe(false);
      await expect(gate.authorizeOnce({ ...binding(), deadline: now - 1 })).resolves.toBe(false);
      await expect(gate.authorizeOnce({ ...binding(), deadline: now })).resolves.toBe(false);
      await expect(gate.authorizeOnce({ ...binding(), deadline: now + 3_600_001 })).resolves.toBe(false);
      await expect(gate.authorizeOnce({ ...binding(), ceiling: -1 })).resolves.toBe(false);
      expect(events.size).toBe(0);
      await expect(gate.authorizeOnce({ ...binding(), deadline: now + 3_600_000 })).resolves.toBe(true);
      expect(events.size).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("records reconciliation with the owner and receipt, and pending when the receipt is null", async () => {
    const { pool, appended } = fakePool();
    const gate = createPostgresCapabilityGate(pool);
    await gate.authorizeOnce(binding());
    await gate.reconcile(operation, "b".repeat(64));
    await gate.reconcile(operation, null);
    expect(appended.map(a => a.event_type)).toEqual(["CAPABILITY_RECONCILED", "CAPABILITY_RECONCILE_PENDING"]);
    expect(appended[0]!.safe_metadata).toEqual({ receiptHash: "b".repeat(64) });
    expect(appended[1]!.safe_metadata).toEqual({ receiptHash: null });
    await expect(gate.reconcile(operation, "not-a-hash")).rejects.toThrow("CAPABILITY_RECEIPT_INVALID");
  });
});
