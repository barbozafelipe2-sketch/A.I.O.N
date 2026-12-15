import { loadServerConfig, type ServerConfig } from "../config/env.js";
import { InMemoryAuthFlowStore, sha256Hex, type AuthFlowStore } from "../auth/oidc.js";
import { exchangeGoogleCode, makeGoogleTokenVerifier } from "../auth/google.js";
import { InMemorySessionStore, createSession, revokeSession, type SessionStore } from "../auth/session.js";
import { PostgresAuthFlowStore, PostgresSessionStore } from "../auth/postgres.js";
import { makeAuthPool } from "../auth/pool.js";
import { issueOwnerSession, lookupOwner, OwnerDenied, type AuthPool, type AuthUser, type OwnerIdentity } from "../auth/identity.js";
import { BudgetLedger } from "../budget/ledger.js";
import { InMemoryJournal } from "../journal/journal.js";
import { InMemoryApprovalStore } from "../security/approvals.js";

/**
 * Function runtime wiring (Fase 02, identity only).
 *
 * Stores are in-memory: correct for local/test and for exercising the
 * contracts, NOT a production persistence claim. Two hard rules keep this
 * honest:
 *  - In APP_ENV=production, capabilities that need durable shared state
 *    (login flows, sessions, ledger) answer DEPENDENCY_UNAVAILABLE until
 *    the Postgres wiring is homologated (Fase 00) — fail closed, never
 *    pretend.
 *  - The owner allowlist comes from configuration (OWNER_GOOGLE_SUB), set
 *    out-of-band by the owner; the first login never self-elects an owner.
 */

export interface Runtime {
  config: ServerConfig;
  authFlows: AuthFlowStore;
  sessions: SessionStore;
  authPool?: AuthPool;
  ledger: BudgetLedger;
  journal: InMemoryJournal;
  approvals: InMemoryApprovalStore;
  users: Map<string, { id: string; issuer: string; sub: string; email?: string; status: "ACTIVE" | "DISABLED" }>;
}

let cached: Runtime | null = null;

/** Invalid configuration must never reach the platform error page. */
export class RuntimeConfigError extends Error {
  constructor(readonly issues: readonly string[]) {
    super("Invalid server configuration");
    this.name = "RuntimeConfigError";
  }
}

export function getRuntime(env: Record<string, string | undefined> = process.env): Runtime {
  if (cached) return cached;
  const loaded = loadServerConfig(env);
  if (!loaded.ok) {
    throw new RuntimeConfigError(loaded.error.issues);
  }
  const config = loaded.config;
  // A DB URL alone cannot enable login. Remote environments never use test stores.
  const remote = config.appEnv === "production" || config.appEnv === "staging";
  const authPool = remote && env.AION_AUTH_DB_ENABLED === "1" &&
    config.databaseUrl && config.sessionSecret && config.ownerGoogleSub &&
    config.googleClientId && config.googleClientSecret
    ? makeAuthPool(config.databaseUrl) : undefined;
  cached = {
    config,
    ...(authPool ? { authPool } : {}),
    authFlows: authPool ? new PostgresAuthFlowStore(authPool, config.sessionSecret!) : new InMemoryAuthFlowStore(),
    sessions: authPool ? new PostgresSessionStore(authPool) : new InMemorySessionStore(),
    ledger: new BudgetLedger(config.budget),
    journal: new InMemoryJournal(),
    approvals: new InMemoryApprovalStore(),
    users: new Map(),
  };
  return cached;
}

/** Remote authentication never falls back to test stores. */
export function durableWiringPending(rt: Runtime): boolean {
  return (rt.config.appEnv === "production" || rt.config.appEnv === "staging") && !rt.authPool;
}
/** Identity persistence does not homologate budgets, journals or paid dispatch. */
export function paidControlsPending(rt: Runtime): boolean {
  return rt.config.appEnv === "production" || rt.config.appEnv === "staging";
}
export async function lookupSessionUser(rt: Runtime, id: string): Promise<AuthUser | undefined> {
  if (rt.authPool) return lookupOwner(rt.authPool, id, rt.config.ownerGoogleSub ?? "");
  if (durableWiringPending(rt)) return undefined;
  return [...rt.users.values()].find(u => u.id === id && u.sub === rt.config.ownerGoogleSub);
}
export async function finishOwnerLogin(rt: Runtime, identity: OwnerIdentity, now: number, previousToken: string | null = null) {
  if (durableWiringPending(rt)) throw new Error("AUTH_DB_REQUIRED");
  const secret = rt.config.sessionSecret ?? "";
  if (rt.authPool) return issueOwnerSession(rt.authPool, rt.config.ownerGoogleSub ?? "", identity, now, secret, previousToken);
  const user = findOrCreateUser(rt, identity);
  if (user.status !== "ACTIVE") throw new OwnerDenied();
  if (previousToken) {
    const previous = await rt.sessions.getByTokenHash(sha256Hex(previousToken));
    if (previous && previous.userId === user.id) await revokeSession(rt.sessions, previous, now);
  }
  return createSession(rt.sessions, {userId:user.id,now,secureSecret:secret,
    ...(identity.authenticatedAt !== undefined ? {authenticatedAt:identity.authenticatedAt} : {})});
}

export function googleOidcDeps(rt: Runtime) {
  const { config } = rt;
  return {
    clientId: config.googleClientId ?? "",
    clientSecret: config.googleClientSecret ?? "",
    redirectUri: `${config.appOrigin}/api/auth/google/callback`,
    allowedSubjects: new Set(config.ownerGoogleSub ? [config.ownerGoogleSub] : []),
    store: rt.authFlows,
    exchangeCode: exchangeGoogleCode,
    verifyIdToken: makeGoogleTokenVerifier(config.googleClientId ?? ""),
  };
}

export function findOrCreateUser(
  rt: Runtime,
  input: { issuer: string; sub: string; email?: string },
): { id: string; issuer: string; sub: string; email?: string; status: "ACTIVE" | "DISABLED" } {
  const key = `${input.issuer}|${input.sub}`;
  let user = rt.users.get(key);
  if (!user) {
    user = {
      id: `user_${rt.users.size + 1}`,
      issuer: input.issuer,
      sub: input.sub,
      ...(input.email ? { email: input.email } : {}),
      status: "ACTIVE",
    };
    rt.users.set(key, user);
  }
  return user;
}
