import { createRemoteJWKSet, jwtVerify } from "jose";
import { GOOGLE_ISSUER, type VerifiedIdToken } from "./oidc.js";

/**
 * Production Google OIDC dependencies (cap. 20.6.3): code exchange happens
 * server-side; the ID token is verified against Google's JWKS with issuer
 * and audience pinning. These functions perform real network calls and are
 * only exercised in a published environment — unit tests inject fixture
 * implementations of the same interfaces (tests/unit/oidc.test.ts).
 */

const GOOGLE_TOKEN_TIMEOUT_MS = 8_000;
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_JWKS_URL = new URL("https://www.googleapis.com/oauth2/v3/certs");

const jwks = createRemoteJWKSet(GOOGLE_JWKS_URL);

export async function exchangeGoogleCode(input: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
}): Promise<{ idToken: string }> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    client_secret: input.clientSecret,
  });
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(GOOGLE_TOKEN_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`google token endpoint returned ${res.status}`);
  const json = (await res.json()) as { id_token?: unknown };
  if (typeof json.id_token !== "string") throw new Error("token response has no id_token");
  return { idToken: json.id_token };
}

export function makeGoogleTokenVerifier(clientId: string) {
  return async (idToken: string): Promise<VerifiedIdToken> => {
    const { payload } = await jwtVerify(idToken, jwks, {
      issuer: GOOGLE_ISSUER,
      audience: clientId,
    });
    return {
      issuer: String(payload.iss),
      subject: String(payload.sub),
      audience: Array.isArray(payload.aud) ? String(payload.aud[0]) : String(payload.aud),
      expiresAt: Number(payload.exp),
      ...(typeof payload.auth_time === "number" && Number.isSafeInteger(payload.auth_time) ? { authTime: payload.auth_time } : {}),
      ...(typeof payload["nonce"] === "string" ? { nonce: payload["nonce"] } : {}),
      ...(typeof payload["email"] === "string" ? { email: payload["email"] } : {}),
      ...(typeof payload["email_verified"] === "boolean"
        ? { emailVerified: payload["email_verified"] }
        : {}),
    };
  };
}
