import { beforeAll, describe, expect, it, vi } from "vitest";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from "jose";
import {
  GOOGLE_ISSUER,
  InMemoryAuthFlowStore,
  LoginError,
  completeLoginFlow,
  pkceChallengeS256,
  startLoginFlow,
  type OidcDeps,
  type VerifiedIdToken,
} from "@server/auth/oidc.js";

import { exchangeGoogleCode } from "@server/auth/google.js";

const CLIENT_ID = "fixture-client.apps.googleusercontent.com";
const OWNER_SUB = "fixture-owner-sub-123";
const REDIRECT = "https://aion.example.test/api/auth/google/callback";
/** jose validates exp against the real clock; the flow clock is a fixture.
 *  A real-now future exp satisfies both (flow now is in 2023). */
const FUTURE_EXP = Math.floor(Date.now() / 1000) + 3600;

// Fixture key pair: the test verifier performs REAL signature verification
// against a local JWKS — the same shape as production (remote JWKS), with
// no network and no Google involvement.
let signKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let localJwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  localJwks = createLocalJWKSet({ keys: [{ ...jwk, kid: "fixture-1", alg: "RS256" }] });
});

async function signIdToken(claims: Record<string, unknown>): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "fixture-1" })
    .sign(signKey);
}

async function verifyFixture(idToken: string): Promise<VerifiedIdToken> {
  const { payload } = await jwtVerify(idToken, localJwks, {
    issuer: GOOGLE_ISSUER,
    audience: CLIENT_ID,
  });
  return {
    issuer: String(payload.iss),
    subject: String(payload.sub),
    audience: String(payload.aud),
    expiresAt: Number(payload.exp),
    ...(typeof payload["nonce"] === "string" ? { nonce: payload["nonce"] } : {}),
    ...(typeof payload["email"] === "string" ? { email: payload["email"] } : {}),
  };
}

function makeDeps(overrides: Partial<OidcDeps> = {}): OidcDeps {
  return {
    clientId: CLIENT_ID,
    clientSecret: "fixture-secret",
    redirectUri: REDIRECT,
    allowedSubjects: new Set([OWNER_SUB]),
    store: new InMemoryAuthFlowStore(),
    exchangeCode: async () => ({ idToken: "placeholder" }),
    verifyIdToken: verifyFixture,
    now: () => 1_700_000_000_000,
    ...overrides,
  };
}

async function startAndCapture(deps: OidcDeps) {
  const { authorizeUrl } = await startLoginFlow(deps, "/chat");
  const url = new URL(authorizeUrl);
  return {
    state: url.searchParams.get("state")!,
    nonce: url.searchParams.get("nonce")!,
    challenge: url.searchParams.get("code_challenge")!,
  };
}

describe("PKCE (RFC 7636)", () => {
  it("matches the RFC 7636 appendix B test vector", () => {
    expect(pkceChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("authorize URL carries S256 challenge, state and nonce; scope is login-only", async () => {
    const deps = makeDeps();
    const { authorizeUrl } = await startLoginFlow(deps);
    const url = new URL(authorizeUrl);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe("openid email profile");
    expect(url.searchParams.get("scope")).not.toContain("drive");
    expect(url.searchParams.get("scope")).not.toContain("gmail");
  });
});

describe("completeLoginFlow (F01-T03)", () => {
  it("accepts a valid token for the allowlisted owner", async () => {
    const deps = makeDeps();
    const { state, nonce } = await startAndCapture(deps);
    const idToken = await signIdToken({
      iss: GOOGLE_ISSUER,
      sub: OWNER_SUB,
      aud: CLIENT_ID,
      exp: FUTURE_EXP,
      nonce,
      email: "owner@example.test",
    });
    deps.exchangeCode = async () => ({ idToken });
    const identity = await completeLoginFlow(deps, { state, code: "fixture-code" });
    expect(identity.subject).toBe(OWNER_SUB);
    expect(identity.returnPath).toBe("/chat");
  });

  it("denies replay of the same state", async () => {
    const deps = makeDeps();
    const { state, nonce } = await startAndCapture(deps);
    const idToken = await signIdToken({
      iss: GOOGLE_ISSUER, sub: OWNER_SUB, aud: CLIENT_ID, exp: FUTURE_EXP, nonce,
    });
    deps.exchangeCode = async () => ({ idToken });
    await completeLoginFlow(deps, { state, code: "fixture-code" });
    await expect(completeLoginFlow(deps, { state, code: "fixture-code" })).rejects.toMatchObject({
      code: "STATE_REPLAYED_OR_EXPIRED",
    });
  });

  it("denies an unknown state", async () => {
    const deps = makeDeps();
    await expect(
      completeLoginFlow(deps, { state: "nope", code: "x" }),
    ).rejects.toBeInstanceOf(LoginError);
  });

  it("denies a nonce mismatch", async () => {
    const deps = makeDeps();
    const { state } = await startAndCapture(deps);
    const idToken = await signIdToken({
      iss: GOOGLE_ISSUER, sub: OWNER_SUB, aud: CLIENT_ID, exp: FUTURE_EXP, nonce: "other-nonce",
    });
    deps.exchangeCode = async () => ({ idToken });
    await expect(completeLoginFlow(deps, { state, code: "c" })).rejects.toMatchObject({
      code: "NONCE_MISMATCH",
    });
  });

  it("denies a third party with a valid Google token (not allowlisted)", async () => {
    const deps = makeDeps();
    const { state, nonce } = await startAndCapture(deps);
    const idToken = await signIdToken({
      iss: GOOGLE_ISSUER, sub: "someone-else", aud: CLIENT_ID, exp: FUTURE_EXP, nonce,
      email: "owner@example.test", // same email, different sub: email is not identity
    });
    deps.exchangeCode = async () => ({ idToken });
    await expect(completeLoginFlow(deps, { state, code: "c" })).rejects.toMatchObject({
      code: "NOT_ALLOWLISTED",
    });
  });

  it("denies an expired token and a wrong audience", async () => {
    const deps = makeDeps();
    const first = await startAndCapture(deps);
    const expired = await signIdToken({
      iss: GOOGLE_ISSUER, sub: OWNER_SUB, aud: CLIENT_ID, exp: 1_600_000_000, nonce: first.nonce,
    });
    deps.exchangeCode = async () => ({ idToken: expired });
    // jose enforces exp inside the verifier, so the denial surfaces as
    // TOKEN_INVALID; completeLoginFlow's own TOKEN_EXPIRED check is the
    // second layer for verifiers that return claims without enforcing.
    await expect(completeLoginFlow(deps, { state: first.state, code: "c" })).rejects.toMatchObject({
      code: "TOKEN_INVALID",
    });

    const deps2 = makeDeps();
    const second = await startAndCapture(deps2);
    const wrongAud = await signIdToken({
      iss: GOOGLE_ISSUER, sub: OWNER_SUB, aud: "another-client", exp: FUTURE_EXP, nonce: second.nonce,
    });
    deps2.exchangeCode = async () => ({ idToken: wrongAud });
    // jose rejects on audience before our mapping: any LoginError is a denial.
    await expect(completeLoginFlow(deps2, { state: second.state, code: "c" })).rejects.toBeInstanceOf(
      LoginError,
    );
  });
});

describe("Google exchange deadline", () => {
  it("bounds token exchange, consumes state and never verifies a token after timeout", async () => {
    const abort = AbortSignal.abort(new DOMException("fixture timeout", "TimeoutError"));
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort);
    const fakeFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      expect(init?.signal).toBe(abort);
      throw init?.signal?.reason;
    });
    vi.stubGlobal("fetch", fakeFetch);
    try {
      const verify = vi.fn(verifyFixture);
      const deps = makeDeps({ exchangeCode: exchangeGoogleCode, verifyIdToken: verify });
      const first = await startAndCapture(deps);
      const callback = { state: first.state, code: "fixture-code" };
      await expect(completeLoginFlow(deps, callback)).rejects.toMatchObject({ code: "TOKEN_EXCHANGE_FAILED" });
      await expect(completeLoginFlow(deps, callback)).rejects.toMatchObject({ code: "STATE_REPLAYED_OR_EXPIRED" });
      expect(fakeFetch).toHaveBeenCalledTimes(1);
      expect(timeout).toHaveBeenCalledWith(8_000);
      expect(verify).not.toHaveBeenCalled();
      const next = await startAndCapture(deps);
      expect(next.state).not.toBe(first.state);
      expect(next.challenge).not.toBe(first.challenge);
    } finally {
      timeout.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
