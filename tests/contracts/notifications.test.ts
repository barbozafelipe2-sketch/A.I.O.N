import { describe, expect, it } from "vitest";
import {
  deliverOperationalAlerts,
  notificationsRepository,
} from "../../src/server/notifications/notifications-service.js";
import type { AuthPool } from "../../src/server/auth/identity.js";
import type { OperationalAlert } from "../../src/server/operations/operational-alerts.js";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

type Row = {
  id: string; kind: string; dedupe_key: string; title: string; body: string | null;
  critical: boolean; read_at: Date | null; created_at: Date; user_id: string;
};

/** Minimal in-memory stand-in for the notifications table semantics:
 *  unique (user_id, dedupe_key), owner-scoped reads and updates. */
function fakePool() {
  const rows: Row[] = [];
  let seq = 0;
  const pool = {
    async query(text: string, params: unknown[] = []) {
      const [owner, a, b] = params as [string, unknown, unknown];
      if (text.startsWith("INSERT INTO notifications")) {
        const [, kind, dedupe, title, body, critical] = params as [string, string, string, string, string | null, boolean];
        if (rows.some((r) => r.user_id === owner && r.dedupe_key === dedupe)) return { rows: [] };
        seq += 1;
        const row: Row = {
          id: `33333333-3333-4333-8333-${String(seq).padStart(12, "0")}`,
          kind, dedupe_key: dedupe, title, body, critical,
          read_at: null, created_at: new Date(1_700_000_000_000 + seq), user_id: owner,
        };
        rows.push(row);
        return { rows: [row] };
      }
      if (text.startsWith("SELECT count(*)")) {
        return { rows: [{ count: String(rows.filter((r) => r.user_id === owner && !r.read_at).length) }] };
      }
      if (text.startsWith("SELECT id,kind") || text.startsWith("SELECT " + "id")) {
        const unreadOnly = a === true;
        const limit = Number(b ?? 30);
        return {
          rows: rows
            .filter((r) => r.user_id === owner && (!unreadOnly || !r.read_at))
            .sort((x, y) => y.created_at.getTime() - x.created_at.getTime())
            .slice(0, limit),
        };
      }
      if (text.startsWith("UPDATE notifications")) {
        const row = rows.find((r) => r.user_id === owner && r.id === a && !r.read_at);
        if (row) { row.read_at = new Date(); return { rows: [{ id: row.id }] }; }
        return { rows: [] };
      }
      if (text.startsWith("SELECT id FROM notifications")) {
        return { rows: rows.filter((r) => r.user_id === owner && r.id === a).map((r) => ({ id: r.id })) };
      }
      throw Error("UNEXPECTED_SQL");
    },
  };
  return pool as unknown as AuthPool;
}

const alert = (decision: OperationalAlert["decision"], dedupeKey = "ops:cost:1:2"): OperationalAlert => ({
  candidate: { dedupeKey, kind: "ALERT", relevance: 0.95, estimatedCostMicrousd: 0, preAuthorizedAction: false, critical: true },
  decision,
  reasons: [],
  title: "Custo confirmado acima do limite",
  body: "corpo",
});

describe("notifications service (Fases 08/09)", () => {
  it("creates once per dedupe key and counts unread", async () => {
    const repo = notificationsRepository(fakePool(), OWNER);
    const first = await repo.create({ kind: "ALERT", dedupeKey: "ops:cost:1:2", title: "t", body: "b", critical: true });
    expect(first?.title).toBe("t");
    expect(await repo.create({ kind: "ALERT", dedupeKey: "ops:cost:1:2", title: "t", body: "b" })).toBeNull();
    expect(await repo.unreadCount()).toBe(1);
    expect(await repo.list({ unreadOnly: true })).toHaveLength(1);
  });

  it("scopes everything to the owner", async () => {
    const pool = fakePool();
    const mine = notificationsRepository(pool, OWNER);
    const theirs = notificationsRepository(pool, OTHER);
    const created = await mine.create({ kind: "ALERT", dedupeKey: "k1", title: "t" });
    expect(await theirs.list()).toEqual([]);
    expect(await theirs.markRead(created!.id)).toBe(false);
    expect(await mine.markRead(created!.id)).toBe(true);
    expect(await mine.markRead(created!.id)).toBe(true); // already read is still done
    expect(await mine.unreadCount()).toBe(0);
  });

  it("delivers only DELIVER verdicts, once, honoring muted kinds", async () => {
    const repo = notificationsRepository(fakePool(), OWNER);
    expect(await deliverOperationalAlerts(repo, [alert("DELIVER"), alert("DROP_DUPLICATE", "ops:cost:3:4")])).toBe(1);
    expect(await deliverOperationalAlerts(repo, [alert("DELIVER")])).toBe(0); // dedupe collapses
    const briefing: OperationalAlert = {
      ...alert("DELIVER", "brief:1"),
      candidate: { dedupeKey: "brief:1", kind: "BRIEFING", relevance: 1, estimatedCostMicrousd: 0, preAuthorizedAction: false, critical: false },
    };
    expect(await deliverOperationalAlerts(repo, [briefing], new Set(["BRIEFING"]))).toBe(0);
    expect(await repo.unreadCount()).toBe(1);
  });

  it("rejects malformed notifications instead of storing them", async () => {
    const repo = notificationsRepository(fakePool(), OWNER);
    await expect(repo.create({ kind: "ALERT", dedupeKey: "", title: "t" })).rejects.toThrow();
    await expect(repo.create({ kind: "NOPE", dedupeKey: "k", title: "t" })).rejects.toThrow();
  });
});
