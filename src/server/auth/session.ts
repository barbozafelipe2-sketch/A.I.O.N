import { createHmac, randomUUID } from "node:crypto";
import { newOpaqueToken, safeEqual, sha256Hex } from "./oidc.js";

/**
 * Sessions & CSRF (Blueprint 1.0, cap. 20.6.3 / F01-03).
 *
 * - The session token is random; only its SHA-256 hash is ever stored.
 * - Cookie: `__Host-aion_session`, Secure, HttpOnly, SameSite=Lax, Path=/,
 *   no Domain. The `__Host-` prefix makes the browser enforce exactly that.
 * - Rotation on login/reauth invalidates only the presented browser session.
 * - CSRF tokens are HMACs bound to the session id — a token minted for one
 *   session is useless for another.
 */

export const SESSION_COOKIE_NAME = "__Host-aion_session";
export const SESSION_ABSOLUTE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // proposta 20.6.3
export const SESSION_IDLE_TTL_MS = 24 * 60 * 60 * 1000; // proposta 20.6.3
export const REAUTH_WINDOW_MS = 5 * 60 * 1000; // reautenticação sensível: 5 min

export interface SessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  createdAt: number;
  expiresAt: number; // absolute
  lastSeenAt: number;
  revokedAt: number | null;
  reauthenticatedAt: number | null;
}

export interface SessionStore {
  save(session: SessionRecord): Promise<void>;
  getByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  update(session: SessionRecord): Promise<void>;
  revokeAllForUser(userId: string, now: number): Promise<void>;
  touchIfActive?(session: SessionRecord, now: number): Promise<boolean>;
}

export class InMemorySessionStore implements SessionStore {
  private byHash = new Map<string, SessionRecord>();

  async save(session: SessionRecord): Promise<void> {
    this.byHash.set(session.tokenHash, { ...session });
  }
  async getByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    const s = this.byHash.get(tokenHash);
    return s ? { ...s } : null;
  }
  async update(session: SessionRecord): Promise<void> {
    const row = this.byHash.get(session.tokenHash);
    if (!row || row.id !== session.id || row.userId !== session.userId) return;
    row.lastSeenAt = Math.max(row.lastSeenAt, session.lastSeenAt);
    row.revokedAt = row.revokedAt ?? session.revokedAt;
  }
  async touchIfActive(session: SessionRecord, now: number): Promise<boolean> {
    const row=this.byHash.get(session.tokenHash);
    if (!row || row.id!==session.id || row.userId!==session.userId || row.revokedAt!==null ||
        row.expiresAt<=now || row.lastSeenAt+SESSION_IDLE_TTL_MS<=now) return false;
    row.lastSeenAt=Math.max(row.lastSeenAt,now);
    return true;
  }
  async revokeAllForUser(userId: string, now: number): Promise<void> {
    for (const s of this.byHash.values()) {
      if (s.userId === userId && s.revokedAt === null) s.revokedAt = now;
    }
  }
  /** Test helper: raw view of what would be persisted. */
  dump(): SessionRecord[] {
    return [...this.byHash.values()].map((s) => ({ ...s }));
  }
}

export interface CreatedSession {
  session: SessionRecord;
  /** Raw token — shown to the client cookie once, never stored. */
  token: string;
  cookie: string;
}

export function serializeSessionCookie(token: string, maxAgeSeconds: number): string {
  return [
    `${SESSION_COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ].join("; ");
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export function parseSessionCookie(cookieHeader: string | null | undefined): string | null {
  if (!cookieHeader) return null;
  let token: string | undefined;
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name !== SESSION_COOKIE_NAME) continue;
    const next=rest.join("=");
    if (token!==undefined || !next || next.length>256) return null;
    token=next;
  }
  return token??null;
}

export async function createSession(
  store: SessionStore,
  input: { userId: string; now: number; secureSecret: string; authenticatedAt?: number },
): Promise<CreatedSession> {
  const token = newOpaqueToken(32);
  const session: SessionRecord = {
    id: randomUUID(),
    userId: input.userId,
    tokenHash: sha256Hex(token),
    createdAt: input.now,
    expiresAt: input.now + SESSION_ABSOLUTE_TTL_MS,
    lastSeenAt: input.now,
    revokedAt: null,
    reauthenticatedAt: typeof input.authenticatedAt === "number" && Number.isSafeInteger(input.authenticatedAt) &&
      input.authenticatedAt > 0 && input.authenticatedAt <= input.now &&
      input.authenticatedAt + REAUTH_WINDOW_MS > input.now ? input.authenticatedAt : null,
  };
  await store.save(session);
  return {
    session,
    token,
    cookie: serializeSessionCookie(token, SESSION_ABSOLUTE_TTL_MS / 1000),
  };
}

/** Explicit global revocation only; normal browser login must not call this. */
export async function rotateSessions(
  store: SessionStore,
  userId: string,
  now: number,
): Promise<void> {
  await store.revokeAllForUser(userId, now);
}

export type SessionValidation =
  | { ok: true; session: SessionRecord }
  | { ok: false; reason: "missing" | "unknown" | "revoked" | "expired" | "idle" };

export async function validateSession(
  store: SessionStore,
  token: string | null,
  now: number,
): Promise<SessionValidation> {
  if (!token) return { ok: false, reason: "missing" };
  const session = await store.getByTokenHash(sha256Hex(token));
  if (!session) return { ok: false, reason: "unknown" };
  if (session.revokedAt !== null) return { ok: false, reason: "revoked" };
  if (session.expiresAt <= now) return { ok: false, reason: "expired" };
  if (session.lastSeenAt + SESSION_IDLE_TTL_MS <= now) {
    return { ok: false, reason: "idle" };
  }
  return { ok: true, session };
}

export async function touchSession(
  store: SessionStore,
  session: SessionRecord,
  now: number,
): Promise<void> {
  if (!await refreshActiveSession(store, session, now)) throw Error("SESSION_NOT_ACTIVE");
}

/** Never issue refreshed session metadata on a stale, revoked or foreign row. */
export async function refreshActiveSession(store: SessionStore, session: SessionRecord, now: number): Promise<boolean> {
  if (!store.touchIfActive || !Number.isSafeInteger(now)) return false;
  return store.touchIfActive(session,now);
}

export async function revokeSession(
  store: SessionStore,
  session: SessionRecord,
  now: number,
): Promise<void> {
  await store.update({ ...session, revokedAt: now });
}

export function hasRecentReauth(session: SessionRecord, now: number): boolean {
  return (
    Number.isSafeInteger(now) &&
    session.reauthenticatedAt !== null &&
    Number.isSafeInteger(session.reauthenticatedAt) &&
    session.reauthenticatedAt <= now &&
    session.reauthenticatedAt + REAUTH_WINDOW_MS > now
  );
}

// --- CSRF -------------------------------------------------------------------

export function issueCsrfToken(sessionSecret: string, sessionId: string): string {
  return createHmac("sha256", sessionSecret).update(`csrf:${sessionId}`).digest("base64url");
}

export function verifyCsrfToken(
  sessionSecret: string,
  sessionId: string,
  presented: string | null | undefined,
): boolean {
  if (!presented) return false;
  return safeEqual(issueCsrfToken(sessionSecret, sessionId), presented);
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Mutating methods require a valid CSRF token; safe methods never do. */
export function csrfRequired(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}
