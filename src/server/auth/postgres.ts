import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { sha256Hex, safeEqual, type AuthFlowRecord, type AuthFlowStore } from "./oidc.js";
import { SESSION_IDLE_TTL_MS, type SessionRecord, type SessionStore } from "./session.js";

/** Driver-neutral parameterized PostgreSQL interface. No implicit production connection. */
export interface AuthSql {
  query<T>(statement: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

type FlowRow = {
  state_hash: string; nonce_hash: string; pkce_verifier_encrypted: string;
  return_path: string; created_at: Date; expires_at: Date; consumed_at: Date | null;
};
type SessionRow = {
  id: string; user_id: string; token_hash: string; created_at: Date;
  expires_at: Date; last_seen_at: Date; revoked_at: Date | null; reauthenticated_at: Date | null;
};
const date = (ms: number) => new Date(ms);
const optionalDate = (ms: number | null) => ms === null ? null : date(ms);
const optionalMs = (d: Date | null) => d === null ? null : d.getTime();

function flowKey(secret: string): Buffer {
  if (secret.length < 32) throw new Error("AUTH_FLOW_KEY_INVALID");
  return createHmac("sha256", secret).update("aion:oidc-flow:v1").digest();
}
function seal(key: Buffer, flow: AuthFlowRecord): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(flow.stateHash));
  const ciphertext = Buffer.concat([c.update(JSON.stringify({
    nonce: flow.nonce, verifier: flow.pkceVerifier,
  }), "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url")].join(".");
}
function open(key: Buffer, row: FlowRow): { nonce: string; verifier: string } {
  const [version, iv, tag, ciphertext, ...extra] = row.pkce_verifier_encrypted.split(".");
  if (version !== "v1" || !iv || !tag || !ciphertext || extra.length) {
    throw new Error("AUTH_FLOW_CIPHERTEXT_INVALID");
  }
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), { authTagLength: 16 });
  d.setAAD(Buffer.from(row.state_hash));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  const decoded: unknown = JSON.parse(Buffer.concat([
    d.update(Buffer.from(ciphertext, "base64url")), d.final(),
  ]).toString("utf8"));
  if (typeof decoded !== "object" || decoded === null ||
      !("nonce" in decoded) || !("verifier" in decoded) ||
      typeof decoded.nonce !== "string" || typeof decoded.verifier !== "string" ||
      !safeEqual(sha256Hex(decoded.nonce), row.nonce_hash)) {
    throw new Error("AUTH_FLOW_INTEGRITY_INVALID");
  }
  return { nonce: decoded.nonce, verifier: decoded.verifier };
}

/** State is consumed with a single conditional UPDATE, including across workers.
 * The nonce and verifier are authenticated-encrypted; plaintext is never stored.
 * A key rotation invalidates outstanding login flows (fail closed).
 */
export class PostgresAuthFlowStore implements AuthFlowStore {
  private readonly key: Buffer;
  constructor(private readonly db: AuthSql, sessionSecret: string) {
    this.key = flowKey(sessionSecret);
  }
  async save(flow: AuthFlowRecord): Promise<void> {
    await this.db.query(`
      INSERT INTO auth_flows
        (state_hash, nonce_hash, pkce_verifier_encrypted, return_path, created_at, expires_at, consumed_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
    `, [flow.stateHash, sha256Hex(flow.nonce), seal(this.key, flow), flow.returnPath,
      date(flow.createdAt), date(flow.expiresAt), optionalDate(flow.consumedAt)]);
  }
  async consume(stateHash: string, now: number): Promise<AuthFlowRecord | null> {
    const { rows: [row] } = await this.db.query<FlowRow>(`
      UPDATE auth_flows SET consumed_at = $2
      WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > $2
      RETURNING state_hash, nonce_hash, pkce_verifier_encrypted, return_path,
        created_at, expires_at, consumed_at
    `, [stateHash, date(now)]);
    if (!row) return null;
    const { nonce, verifier } = open(this.key, row);
    return {
      stateHash: row.state_hash, nonce, pkceVerifier: verifier, returnPath: row.return_path,
      createdAt: row.created_at.getTime(), expiresAt: row.expires_at.getTime(),
      consumedAt: optionalMs(row.consumed_at),
    };
  }
}

function mapSession(row: SessionRow): SessionRecord {
  return {
    id: row.id, userId: row.user_id, tokenHash: row.token_hash,
    createdAt: row.created_at.getTime(), expiresAt: row.expires_at.getTime(),
    lastSeenAt: row.last_seen_at.getTime(), revokedAt: optionalMs(row.revoked_at),
    reauthenticatedAt: optionalMs(row.reauthenticated_at),
  };
}

/** Persist only token hashes. Stale touches cannot reverse a revocation or
 * move last_seen_at backwards. Login rotation + issuance still needs a
 * transaction in the production composition layer before enabling login. */
export class PostgresSessionStore implements SessionStore {
  constructor(private readonly db: AuthSql) {}
  async save(s: SessionRecord): Promise<void> {
    await this.db.query(`
      INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at,
        last_seen_at, revoked_at, reauthenticated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    `, [s.id, s.userId, s.tokenHash, date(s.createdAt), date(s.expiresAt),
      date(s.lastSeenAt), optionalDate(s.revokedAt), optionalDate(s.reauthenticatedAt)]);
  }
  async getByTokenHash(hash: string): Promise<SessionRecord | null> {
    const { rows: [row] } = await this.db.query<SessionRow>(`
      SELECT s.id,s.user_id,s.token_hash,s.created_at,s.expires_at,
        s.last_seen_at,s.revoked_at,s.reauthenticated_at
      FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=$1 AND u.status='ACTIVE'
    `, [hash]);
    return row ? mapSession(row) : null;
  }
  async update(s: SessionRecord): Promise<void> {
    await this.db.query(`
      UPDATE sessions SET last_seen_at=GREATEST(last_seen_at,$4),
        revoked_at=COALESCE(revoked_at,$5)
      WHERE id=$1 AND user_id=$2 AND token_hash=$3
    `, [s.id, s.userId, s.tokenHash, date(s.lastSeenAt), optionalDate(s.revokedAt)]);
  }
  async touchIfActive(session: SessionRecord, now: number): Promise<boolean> {
    const {rows}=await this.db.query<{id:string}>(`
      UPDATE sessions s SET last_seen_at=GREATEST(s.last_seen_at,$4)
        FROM users u
       WHERE s.user_id=u.id AND u.status='ACTIVE'
         AND s.id=$1 AND s.user_id=$2 AND s.token_hash=$3 AND s.revoked_at IS NULL
         AND s.expires_at>$4 AND s.last_seen_at>$5
       RETURNING s.id
    `,[session.id,session.userId,session.tokenHash,date(now),date(now-SESSION_IDLE_TTL_MS)]);
    return rows.length===1;
  }
  async revokeAllForUser(userId: string, now: number): Promise<void> {
    await this.db.query(`
      UPDATE sessions SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL
    `, [userId, date(now)]);
  }
}
