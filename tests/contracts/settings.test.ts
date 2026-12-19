import { describe, expect, it } from "vitest";
import { isRunnerEnabled, settingsRepository } from "../../src/server/settings/settings-service.js";
import type { AuthPool } from "../../src/server/auth/identity.js";

const OWNER = "11111111-1111-4111-8111-111111111111";

type Row = {
  preferred_name: string; timezone: string; locale: string;
  notification_preferences: Record<string, boolean>; runner_enabled: boolean; version: number; updated_at: Date;
};

/** In-memory user_settings: one row per user, optimistic version. */
function fakePool() {
  const rows = new Map<string, Row>();
  const pool = {
    async query(text: string, params: unknown[] = []) {
      const [owner, a, b, c, d, enabled, e] = params as [string, string, string, string, string, boolean, number];
      if (text.startsWith("SELECT") && text.includes("FROM user_settings")) {
        const row = rows.get(owner);
        return { rows: row ? [row] : [] };
      }
      if (text.startsWith("INSERT INTO user_settings")) {
        if (rows.has(owner)) return { rows: [] };
        const row: Row = {
          preferred_name: a, timezone: b, locale: c,
          notification_preferences: JSON.parse(d), runner_enabled:enabled, version: 1, updated_at: new Date(),
        };
        rows.set(owner, row);
        return { rows: [row] };
      }
      if (text.startsWith("UPDATE user_settings")) {
        const row = rows.get(owner);
        if (!row || row.version !== e) return { rows: [] };
        const next: Row = {
          preferred_name: a, timezone: b, locale: c,
          notification_preferences: JSON.parse(d), runner_enabled:enabled, version: row.version + 1, updated_at: new Date(),
        };
        rows.set(owner, next);
        return { rows: [next] };
      }
      throw Error("UNEXPECTED_SQL");
    },
  };
  return pool as unknown as AuthPool;
}

describe("settings service (F08-006 contract)", () => {
  it("returns declared defaults with version 0 before the first save", async () => {
    const repo = settingsRepository(fakePool(), OWNER);
    const current = await repo.get();
    expect(current.version).toBe(0);
    expect(current.preferredName).toBe("Barboza");
    expect(current.timezone).toBe("America/New_York");
    expect(current.updatedAt).toBeNull();
  });

  it("creates on first PATCH and merges notification preferences by key", async () => {
    const repo = settingsRepository(fakePool(), OWNER);
    const first = await repo.patch({ expectedVersion: 0, fields: { notificationPreferences: { briefing: true } } });
    expect(first.kind).toBe("UPDATED");
    if (first.kind !== "UPDATED") return;
    expect(first.settings.version).toBe(1);
    const second = await repo.patch({
      expectedVersion: 1,
      fields: { preferredName: "Felipe", notificationPreferences: { email: false } },
    });
    expect(second.kind).toBe("UPDATED");
    if (second.kind !== "UPDATED") return;
    expect(second.settings.preferredName).toBe("Felipe");
    expect(second.settings.notificationPreferences).toEqual({ briefing: true, email: false });
  });

  it("defaults off, saves only for the authenticated owner, and explicitly switches off", async () => {
    const pool=fakePool(),repo=settingsRepository(pool,OWNER);
    const other="22222222-2222-4222-8222-222222222222";
    expect(await isRunnerEnabled(pool,OWNER)).toBe(false);
    await repo.patch({expectedVersion:0,fields:{runnerEnabled:true}});
    expect(await isRunnerEnabled(pool,OWNER)).toBe(true);
    expect(await isRunnerEnabled(pool,other)).toBe(false);
    await repo.patch({expectedVersion:1,fields:{locale:"en-US"}});
    expect(await isRunnerEnabled(pool,OWNER)).toBe(true);
    await repo.patch({expectedVersion:2,fields:{runnerEnabled:false}});
    expect(await isRunnerEnabled(pool,OWNER)).toBe(false);
  });

  it("rejects a stale writer with STALE instead of overwriting", async () => {
    const repo = settingsRepository(fakePool(), OWNER);
    await repo.patch({ expectedVersion: 0, fields: { preferredName: "Um" } });
    const stale = await repo.patch({ expectedVersion: 0, fields: { preferredName: "Dois" } });
    expect(stale.kind).toBe("STALE");
    expect((await repo.get()).preferredName).toBe("Um");
  });

  it("validates timezone, locale and empty patches", async () => {
    const repo = settingsRepository(fakePool(), OWNER);
    await expect(repo.patch({ expectedVersion: 0, fields: { timezone: "Mars/Olympus" } })).rejects.toThrow();
    await expect(repo.patch({ expectedVersion: 0, fields: { locale: "x" } })).rejects.toThrow();
    await expect(repo.patch({ expectedVersion: 0, fields: {} })).rejects.toThrow();
    await expect(repo.patch({ expectedVersion: 0, fields: { avatar: "x" } })).rejects.toThrow();
  });
});
