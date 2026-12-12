import { loadServerConfig, type ServerConfig } from "../config/env.js";
import { InMemoryAuthFlowStore } from "../auth/oidc.js";
import { exchangeGoogleCode, makeGoogleTokenVerifier } from "../auth/google.js";
import { InMemorySessionStore } from "../auth/session.js";
import { BudgetLedger } from "../budget/ledger.js";
import { InMemoryJournal } from "../journal/journal.js";
import { InMemoryApprovalStore } from "../security/approvals.js";

/**
 * Function runtime wiring (Fase 01).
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
  authFlows: InMemoryAuthFlowStore;
  sessions: InMemorySessionStore;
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
  cached = {
    config,
    authFlows: new InMemoryAuthFlowStore(),
    sessions: new InMemorySessionStore(),
    ledger: new BudgetLedger(config.budget),
    journal: new InMemoryJournal(),
    approvals: new InMemoryApprovalStore(),
    users: new Map(),
  };
  return cached;
}

/** True when durable wiring is still pending and the env is production. */
export function durableWiringPending(config: ServerConfig): boolean {
  return config.appEnv === "production";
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
