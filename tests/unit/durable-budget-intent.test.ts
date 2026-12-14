import { describe, expect, it, vi } from "vitest";
import type { AuthClient } from "../../src/server/auth/identity.js";
import { releaseLockedHold, validBudgetIntentBuckets } from "../../src/server/budget/postgres-controls.js";

describe("durable budget intent", () => {
  it("accepts the required buckets and optional mission bucket exactly once", () => {
    expect(validBudgetIntentBuckets(["day", "month"])).toBe(true);
    expect(validBudgetIntentBuckets(["day", "month", "mission"])).toBe(true);
    expect(validBudgetIntentBuckets(["day", "month", "mission", "extra"])).toBe(false);
    expect(validBudgetIntentBuckets(["day", null])).toBe(false);
  });

  it("rejects duplicate bucket references before changing reserved funds", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM budget_reservations"))
        return { rows: [{ id: "hold", amount_microusd: "2", status: "HELD", operation_id: "op" }] };
      if (sql.includes("SELECT task_id,step_id"))
        return { rows: [{ task_id: "task", step_id: "step" }] };
      if (sql.includes("SELECT safe_metadata"))
        return { rows: [{ safe_metadata: { bucketIds: ["day", "day"] } }] };
      return { rows: [{ id: "ok" }] };
    });
    const db: AuthClient = { query: query as unknown as AuthClient["query"], release: () => undefined };
    await expect(releaseLockedHold(db, "owner", "hold")).rejects.toThrow("INTENT_MISSING");
    expect(query.mock.calls.some(([sql]) => sql.includes("UPDATE budget_buckets"))).toBe(false);
  });
});
