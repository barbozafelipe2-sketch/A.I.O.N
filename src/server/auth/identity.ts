import { GOOGLE_ISSUER, sha256Hex } from "./oidc.js";
import { createSession, type CreatedSession } from "./session.js";
import { PostgresSessionStore, type AuthSql } from "./postgres.js";

export type OwnerIdentity = { issuer: string; sub: string; email?: string; authenticatedAt?: number };
export type AuthUser = OwnerIdentity & { id: string; status: "ACTIVE" | "DISABLED" };
export interface AuthClient extends AuthSql { release(): void }
export interface AuthPool extends AuthSql { connect(): Promise<AuthClient> }
type UserRow = { id: string; google_issuer: string; google_sub: string; email: string | null; status: "ACTIVE" | "DISABLED" };
const mapped = (row: UserRow): AuthUser => ({
  id: row.id, issuer: row.google_issuer, sub: row.google_sub, status: row.status,
  ...(row.email ? { email: row.email } : {}),
});
export class OwnerDenied extends Error {
  constructor() { super("OWNER_DENIED"); this.name = "OwnerDenied"; }
}
export async function lookupOwner(db: AuthSql, id: string, ownerSub: string): Promise<AuthUser | undefined> {
  const { rows: [row] } = await db.query<UserRow>(
    "SELECT id,google_issuer,google_sub,email,status FROM users WHERE id=$1 AND google_issuer=$2 AND google_sub=$3 AND status='ACTIVE'",
    [id, GOOGLE_ISSUER, ownerSub],
  );
  return row ? mapped(row) : undefined;
}

/** Only a verified and explicitly allowlisted Google identity may enter.
 * The upsert locks the owner row, serializing concurrent session rotations.
 * A cookie is returned only after commit; a disabled user stays disabled.
 */
export async function issueOwnerSession(pool: AuthPool, ownerSub: string, identity: OwnerIdentity,
  now: number, secret: string, previousToken: string | null = null): Promise<CreatedSession> {
  if (!ownerSub || identity.issuer !== GOOGLE_ISSUER || identity.sub !== ownerSub) throw new OwnerDenied();
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const { rows: [row] } = await c.query<UserRow>(`
      INSERT INTO users (google_issuer,google_sub,email,display_name,status)
      VALUES ($1,$2,$3,'Barboza','ACTIVE')
      ON CONFLICT (google_issuer,google_sub) DO UPDATE
      SET email=COALESCE(EXCLUDED.email,users.email)
      WHERE users.status='ACTIVE'
      RETURNING id,google_issuer,google_sub,email,status
    `, [identity.issuer,identity.sub,identity.email ?? null]);
    if (!row) throw new OwnerDenied();
    await c.query("INSERT INTO conversations(user_id,kind) VALUES ($1,'MAIN') ON CONFLICT (user_id) WHERE kind='MAIN' DO NOTHING",[row.id]);
    await c.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES ($1,false,'identity-bootstrap') ON CONFLICT (user_id) DO NOTHING",[row.id]);
    const store = new PostgresSessionStore(c);
    if (previousToken) {
      await c.query("UPDATE sessions SET revoked_at=$3 WHERE user_id=$1 AND token_hash=$2 AND revoked_at IS NULL",[row.id,sha256Hex(previousToken),new Date(now)]);
    }
    const result = await createSession(store,{userId:row.id,now,secureSecret:secret,
      ...(identity.authenticatedAt !== undefined ? {authenticatedAt:identity.authenticatedAt} : {})});
    await c.query("COMMIT");
    return result;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally { c.release(); }
}
