import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresAuthFlowStore, PostgresSessionStore, type AuthSql } from "../../src/server/auth/postgres.js";
import { sha256Hex, type AuthFlowRecord } from "../../src/server/auth/oidc.js";
import { createSession, refreshActiveSession, revokeSession, touchSession, validateSession } from "../../src/server/auth/session.js";
import { issueOwnerSession, lookupOwner, OwnerDenied, type AuthPool } from "../../src/server/auth/identity.js";

const enabled = process.env.AION_AUTH_DB_TEST === "1";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !/^postgres:\/\/postgres:ci-password@localhost:5432\/aion_ci$/.test(url))) {
  throw new Error("Auth integration tests require the disposable CI database");
}
type TestPool = AuthSql & AuthPool & { end(): Promise<void> };
const { Pool } = createRequire(import.meta.url)("pg") as {
  Pool: new (options: { connectionString: string }) => TestPool;
};
const user = randomUUID();
const other = randomUUID();
const secret = "fictional-auth-flow-key-for-ci-only-123456";
let db: TestPool;
const now = 1_800_000_000_000;

describe.runIf(enabled)("PostgreSQL authentication across independent instances", () => {
  beforeAll(async () => {
    db = new Pool({ connectionString: url! });
    for (const id of [user, other]) {
      await db.query("INSERT INTO users (id,google_issuer,google_sub,display_name,status) VALUES ($1,$2,$3,$4,'ACTIVE')",
        [id, "https://accounts.google.com", id, "CI fixture"]);
    }
  });
  afterAll(async () => {
    if (db) {
      await db.query("DELETE FROM sessions WHERE user_id IN ($1,$2)", [user, other]);
      await db.query("DELETE FROM conversations WHERE user_id IN ($1,$2)", [user, other]);
      await db.query("DELETE FROM system_controls WHERE user_id IN ($1,$2)", [user, other]);
      await db.query("DELETE FROM users WHERE id IN ($1,$2)", [user, other]);
      await db.end();
    }
  });
  const flow = (expiresAt = now + 60_000): AuthFlowRecord => ({
    stateHash: sha256Hex(randomUUID()), nonce: "nonce-" + randomUUID(),
    pkceVerifier: "verifier-" + randomUUID(), returnPath: "/", createdAt: now,
    expiresAt, consumedAt: null,
  });
  it("encrypts secrets and consumes a live state only once under concurrent attempts", async () => {
    const record = flow();
    const a = new PostgresAuthFlowStore(db, secret);
    const b = new PostgresAuthFlowStore(db, secret);
    await a.save(record);
    const { rows: [stored] } = await db.query<{ nonce_hash: string; pkce_verifier_encrypted: string }>(
      "SELECT nonce_hash,pkce_verifier_encrypted FROM auth_flows WHERE state_hash=$1", [record.stateHash]);
    expect(stored?.nonce_hash).toBe(sha256Hex(record.nonce));
    expect(stored?.pkce_verifier_encrypted).not.toContain(record.pkceVerifier);
    expect(stored?.pkce_verifier_encrypted).not.toContain(record.nonce);
    const results = await Promise.all([a.consume(record.stateHash, now+1), b.consume(record.stateHash, now+1)]);
    expect(results.filter(Boolean)).toEqual([{ ...record, consumedAt: now+1 }]);
    await db.query("DELETE FROM auth_flows WHERE state_hash=$1", [record.stateHash]);
  });
  it("denies expired flows and rejects wrong decryption keys", async () => {
    const expired = flow(now);
    const active = flow();
    const a = new PostgresAuthFlowStore(db, secret);
    await a.save(expired);
    await a.save(active);
    expect(await a.consume(expired.stateHash, now)).toBeNull();
    const wrong = new PostgresAuthFlowStore(db, "other-fictional-ci-key-123456789012345");
    await expect(wrong.consume(active.stateHash, now)).rejects.toThrow();
    expect(await a.consume(active.stateHash, now)).toBeNull();
    await db.query("DELETE FROM auth_flows WHERE state_hash IN ($1,$2)", [expired.stateHash, active.stateHash]);
  });
  it("serializes concurrent owner sign-ins and denies foreign or disabled identities", async () => {
    const identity={issuer:"https://accounts.google.com",sub:user};
    const a=await issueOwnerSession(db,user,identity,now,secret);
    const independent=await issueOwnerSession(db,user,identity,now,secret);
    const [b,c]=await Promise.all([
      issueOwnerSession(db,user,identity,now+1,secret,a.token),
      issueOwnerSession(db,user,identity,now+2,secret),
    ]);
    const store=new PostgresSessionStore(db);
    expect((await validateSession(store,a.token,now+3)).ok).toBe(false);
    const live=await Promise.all([validateSession(store,b.token,now+3),validateSession(store,c.token,now+3)]);
    expect(live.filter(x=>x.ok)).toHaveLength(2);
    expect((await validateSession(store,independent.token,now+3)).ok).toBe(true);
    const {rows:[rotation]}=await db.query<{count:number}>(
      "SELECT count(*)::int AS count FROM sessions WHERE user_id=$1 AND token_hash=$2 AND revoked_at IS NOT NULL",
      [user,sha256Hex(a.token)]);
    expect(rotation?.count).toBe(1);
    expect(await lookupOwner(db,user,other)).toBeUndefined();
    await expect(issueOwnerSession(db,user,{...identity,sub:other},now+4,secret)).rejects.toBeInstanceOf(OwnerDenied);
    await db.query("UPDATE users SET status='DISABLED' WHERE id=$1",[user]);
    await expect(issueOwnerSession(db,user,identity,now+5,secret)).rejects.toBeInstanceOf(OwnerDenied);
    await db.query("UPDATE users SET status='ACTIVE' WHERE id=$1",[user]);
  });
  it("restores sessions across instances, preserves revocations and isolates owners", async () => {
    const a = new PostgresSessionStore(db);
    const b = new PostgresSessionStore(db);
    const first = await createSession(a, {userId:user,now,secureSecret:secret});
    const second = await createSession(a, {userId:other,now,secureSecret:secret});
    expect((await validateSession(b,first.token,now+1)).ok).toBe(true);
    const stored = await b.getByTokenHash(sha256Hex(first.token));
    expect(stored?.id).toBe(first.session.id);
    expect(JSON.stringify(stored)).not.toContain(first.token);
    expect(await refreshActiveSession(b,{...first.session,userId:other},now+1)).toBe(false);
    expect(await refreshActiveSession(b,first.session,now+1)).toBe(true);
    await revokeSession(a,first.session,now+2);
    expect(await refreshActiveSession(b,first.session,now+3)).toBe(false);
    await expect(touchSession(b,first.session,now+3)).rejects.toThrow("SESSION_NOT_ACTIVE");
    expect(await validateSession(b,first.token,now+4)).toEqual({ok:false,reason:"revoked"});
    await a.revokeAllForUser(user,now+5);
    expect((await validateSession(b,second.token,now+6)).ok).toBe(true);
    await db.query("UPDATE users SET status='DISABLED' WHERE id=$1",[other]);
    expect(await validateSession(b,second.token,now+7)).toEqual({ok:false,reason:"unknown"});
    await db.query("UPDATE users SET status='ACTIVE' WHERE id=$1",[other]);
  });
});
