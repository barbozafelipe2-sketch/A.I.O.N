import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Google OIDC login flow (Blueprint 1.0, cap. 20.6.3 / F01-03).
 *
 * Security properties implemented here:
 * - `state` is random, single-use and consumed atomically (replay is denied).
 * - PKCE S256: only the challenge leaves the server; the verifier stays in
 *   the flow record until the callback.
 * - `nonce` binds the ID token to this exact flow.
 * - The ID token is verified by an injected verifier (signature via JWKS,
 *   issuer, audience, expiry). Identity is the stable (issuer, sub) pair —
 *   an email address is never sufficient.
 * - Access is an allowlist on the stable sub. There is no self-signup and a
 *   third party with a valid Google account is still refused.
 */

export const GOOGLE_ISSUER = "https://accounts.google.com";
export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const AUTH_FLOW_TTL_MS = 10 * 60 * 1000; // proposta 20.6.3: estado OIDC 10 min

export function base64url(buf: Buffer): string {
  return buf.toString("base64url");
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** RFC 7636 S256 code challenge for a verifier. */
export function pkceChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function newPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: pkceChallengeS256(verifier) };
}

export function newOpaqueToken(bytes = 32): string {
  return base64url(randomBytes(bytes));
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export interface AuthFlowRecord {
  stateHash: string;
  nonce: string;
  pkceVerifier: string;
  returnPath: string;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
}

export interface AuthFlowStore {
  save(flow: AuthFlowRecord): Promise<void>;
  /** Atomically marks the flow consumed; returns it only if it was live. */
  consume(stateHash: string, now: number): Promise<AuthFlowRecord | null>;
}

/** In-memory store for tests/local. Production uses the auth_flows table. */
export class InMemoryAuthFlowStore implements AuthFlowStore {
  private flows = new Map<string, AuthFlowRecord>();

  async save(flow: AuthFlowRecord): Promise<void> {
    this.flows.set(flow.stateHash, { ...flow });
  }

  async consume(stateHash: string, now: number): Promise<AuthFlowRecord | null> {
    const flow = this.flows.get(stateHash);
    if (!flow) return null;
    if (flow.consumedAt !== null) return null; // replay
    if (flow.expiresAt <= now) return null; // expired
    flow.consumedAt = now;
    return { ...flow };
  }
}

export interface VerifiedIdToken {
  issuer: string;
  subject: string;
  audience: string;
  expiresAt: number; // seconds since epoch, as in the JWT
  authTime?: number; // signed provider authentication time, in seconds
  nonce?: string;
  email?: string;
  emailVerified?: boolean;
}

export interface OidcDeps {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Owner allowlist: stable Google subs permitted to sign in. */
  allowedSubjects: ReadonlySet<string>;
  store: AuthFlowStore;
  exchangeCode: (input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    clientId: string;
    clientSecret: string;
  }) => Promise<{ idToken: string }>;
  verifyIdToken: (idToken: string) => Promise<VerifiedIdToken>;
  now?: () => number;
}

export type LoginErrorCode =
  | "STATE_INVALID"
  | "STATE_REPLAYED_OR_EXPIRED"
  | "TOKEN_EXCHANGE_FAILED"
  | "TOKEN_INVALID"
  | "ISSUER_MISMATCH"
  | "AUDIENCE_MISMATCH"
  | "TOKEN_EXPIRED"
  | "NONCE_MISMATCH"
  | "NOT_ALLOWLISTED";

export class LoginError extends Error {
  constructor(
    public readonly code: LoginErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LoginError";
  }
}

export async function startLoginFlow(
  deps: OidcDeps,
  returnPath = "/",
): Promise<{ authorizeUrl: string }> {
  const now = (deps.now ?? Date.now)();
  const state = newOpaqueToken(32);
  const nonce = newOpaqueToken(32);
  const { verifier, challenge } = newPkcePair();
  await deps.store.save({
    stateHash: sha256Hex(state),
    nonce,
    pkceVerifier: verifier,
    returnPath,
    createdAt: now,
    expiresAt: now + AUTH_FLOW_TTL_MS,
    consumedAt: null,
  });
  const url = new URL(GOOGLE_AUTHORIZE_URL);
  url.searchParams.set("client_id", deps.clientId);
  url.searchParams.set("redirect_uri", deps.redirectUri);
  url.searchParams.set("response_type", "code");
  // Login only: identity scopes. No Drive/Gmail/Calendar permissions here —
  // service consent is separate (Fase 05).
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("claims", JSON.stringify({id_token:{auth_time:{essential:true}}}));
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return { authorizeUrl: url.toString() };
}

export async function completeLoginFlow(
  deps: OidcDeps,
  input: { state: string; code: string },
): Promise<{ issuer: string; subject: string; email?: string; returnPath: string; authenticatedAt?: number }> {
  const now = (deps.now ?? Date.now)();
  if (!input.state || !input.code) {
    throw new LoginError("STATE_INVALID", "missing state or code");
  }
  const flow = await deps.store.consume(sha256Hex(input.state), now);
  if (!flow) {
    throw new LoginError(
      "STATE_REPLAYED_OR_EXPIRED",
      "state is unknown, already consumed, or expired",
    );
  }

  let idToken: string;
  try {
    const exchanged = await deps.exchangeCode({
      code: input.code,
      codeVerifier: flow.pkceVerifier,
      redirectUri: deps.redirectUri,
      clientId: deps.clientId,
      clientSecret: deps.clientSecret,
    });
    idToken = exchanged.idToken;
  } catch {
    throw new LoginError("TOKEN_EXCHANGE_FAILED", "authorization code exchange failed");
  }

  let claims: VerifiedIdToken;
  try {
    claims = await deps.verifyIdToken(idToken);
  } catch {
    throw new LoginError("TOKEN_INVALID", "ID token verification failed");
  }
  if (claims.issuer !== GOOGLE_ISSUER) {
    throw new LoginError("ISSUER_MISMATCH", "unexpected token issuer");
  }
  if (claims.audience !== deps.clientId) {
    throw new LoginError("AUDIENCE_MISMATCH", "token audience is not this client");
  }
  if (claims.expiresAt * 1000 <= now) {
    throw new LoginError("TOKEN_EXPIRED", "ID token is expired");
  }
  if (!claims.nonce || !safeEqual(claims.nonce, flow.nonce)) {
    throw new LoginError("NONCE_MISMATCH", "token nonce does not match the flow nonce");
  }
  // Allowlist on the stable subject. Email is never an identity proof.
  if (!deps.allowedSubjects.has(claims.subject)) {
    throw new LoginError("NOT_ALLOWLISTED", "subject is not on the owner allowlist");
  }
  return {
    issuer: claims.issuer,
    subject: claims.subject,
    ...(claims.email ? { email: claims.email } : {}),
    returnPath: flow.returnPath,
    ...(typeof claims.authTime === "number" && Number.isSafeInteger(claims.authTime) && claims.authTime > 0 &&
      Number.isSafeInteger(claims.authTime * 1000) && claims.authTime * 1000 <= (deps.now ?? Date.now)()
      ? { authenticatedAt: claims.authTime * 1000 } : {}),
  };
}
