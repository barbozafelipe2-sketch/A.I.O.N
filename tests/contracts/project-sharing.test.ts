import { describe, expect, it } from "vitest";
import { projectSharing } from "../../src/server/projects/sharing.js";
import type { AuthPool } from "../../src/server/auth/identity.js";

const OWNER = "11111111-1111-4111-8111-111111111111";
const GUEST = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const SHARE = "44444444-4444-4444-8444-444444444444";

/** In-memory stand-in keyed on the exact SQL shapes sharing.ts issues. */
function fakePool(mode: "BUSINESS" | "PERSONAL") {
  const state = {
    project: { id: PROJECT, user_id: OWNER, mode, name: "Hub", slug: "hub", description: null, status: "ACTIVE", version: 1 },
    users: [
      { id: OWNER, email: "owner@example.com", status: "ACTIVE" },
      { id: GUEST, email: "guest@example.com", status: "ACTIVE" },
    ],
    shares: [] as { id: string; user_id: string; project_id: string; grantee_user_id: string; grantee_email: string | null; role: "VIEWER"; created_at: Date }[],
  };
  const pool = {
    async query(text: string, params: unknown[] = []) {
      const [a, b, c] = params as [string, string, string];
      if (text.startsWith("SELECT mode FROM projects")) {
        return { rows: state.project.user_id === a && state.project.id === b ? [{ mode: state.project.mode }] : [] };
      }
      if (text.startsWith("SELECT id FROM users")) {
        const user = state.users.find((u) => u.email === a && u.status === "ACTIVE");
        return { rows: user ? [{ id: user.id }] : [] };
      }
      if (text.startsWith("INSERT INTO project_shares")) {
        if (state.shares.some((s) => s.project_id === b && s.grantee_user_id === c)) return { rows: [] };
        const grantee = state.users.find((u) => u.id === c);
        const row = { id: SHARE, user_id: a, project_id: b, grantee_user_id: c, grantee_email: grantee?.email ?? null, role: "VIEWER" as const, created_at: new Date() };
        state.shares.push(row);
        return { rows: [row] };
      }
      if (text.includes("FROM project_shares s JOIN users") && text.includes("s.project_id=$2")) {
        return { rows: state.shares.filter((s) => s.user_id === a && s.project_id === b) };
      }
      if (text.startsWith("SELECT id FROM projects")) {
        return { rows: state.project.user_id === a && state.project.id === b ? [{ id: PROJECT }] : [] };
      }
      if (text.startsWith("DELETE FROM project_shares")) {
        const before = state.shares.length;
        state.shares = state.shares.filter((s) => !(s.user_id === a && s.project_id === b && s.id === c));
        return { rows: state.shares.length < before ? [{ id: c }] : [] };
      }
      if (text.includes("s.grantee_user_id=$1")) {
        const visible = state.shares
          .filter((s) => s.grantee_user_id === a && state.project.mode !== "PERSONAL")
          .map(() => ({
            id: state.project.id, name: state.project.name, slug: state.project.slug,
            description: state.project.description, status: state.project.status,
            mode: state.project.mode, version: state.project.version, owner_email: "owner@example.com",
          }));
        return { rows: visible };
      }
      if (text.includes("WHERE s.grantee_user_id=$1 AND s.project_id=$2")) {
        return { rows: state.shares.some((s) => s.grantee_user_id === a && s.project_id === b) && state.project.mode !== "PERSONAL" ? [{ "?column?": 1 }] : [] };
      }
      throw Error("UNEXPECTED_SQL: " + text.slice(0, 60));
    },
  };
  return { pool: pool as unknown as AuthPool, state };
}

describe("project sharing (Fase 08)", () => {
  it("shares a BUSINESS project by email, once", async () => {
    const { pool } = fakePool("BUSINESS");
    const sharing = projectSharing(pool, OWNER);
    const first = await sharing.share(PROJECT, "Guest@Example.com");
    expect(first.kind).toBe("SHARED");
    const again = await sharing.share(PROJECT, "guest@example.com");
    expect(again.kind).toBe("ALREADY_SHARED");
    expect(await sharing.listShares(PROJECT)).toHaveLength(1);
    expect(await projectSharing(pool, GUEST).sharedWithMe()).toHaveLength(1);
    expect(await projectSharing(pool, GUEST).canView(PROJECT)).toBe(true);
  });

  it("refuses to share a PERSONAL project and never exposes it", async () => {
    const { pool, state } = fakePool("PERSONAL");
    const sharing = projectSharing(pool, OWNER);
    expect((await sharing.share(PROJECT, "guest@example.com")).kind).toBe("PERSONAL_NOT_SHAREABLE");
    // Even with a share row forced in, reads re-check the mode.
    state.shares.push({ id: SHARE, user_id: OWNER, project_id: PROJECT, grantee_user_id: GUEST, grantee_email: "guest@example.com", role: "VIEWER", created_at: new Date() });
    expect(await projectSharing(pool, GUEST).sharedWithMe()).toEqual([]);
    expect(await projectSharing(pool, GUEST).canView(PROJECT)).toBe(false);
  });

  it("refuses unknown grantees and self-shares", async () => {
    const { pool } = fakePool("BUSINESS");
    const sharing = projectSharing(pool, OWNER);
    expect((await sharing.share(PROJECT, "nobody@example.com")).kind).toBe("GRANTEE_NOT_FOUND");
    expect((await sharing.share(PROJECT, "owner@example.com")).kind).toBe("SELF_SHARE");
    expect((await sharing.share("99999999-9999-4999-8999-999999999999", "guest@example.com")).kind).toBe("PROJECT_NOT_FOUND");
  });

  it("revokes a share and the guest loses access", async () => {
    const { pool } = fakePool("CREATIVE" as never);
    const sharing = projectSharing(pool, OWNER);
    const created = await sharing.share(PROJECT, "guest@example.com");
    expect(created.kind).toBe("SHARED");
    if (created.kind === "SHARED") {
      expect(await sharing.revoke(PROJECT, created.share.id)).toBe(true);
    }
    expect(await projectSharing(pool, GUEST).canView(PROJECT)).toBe(false);
  });
});
