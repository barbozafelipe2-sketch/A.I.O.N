import { generateKeyPairSync, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { configuredWebPush, supportedPushEndpoint } from "../../src/server/notifications/web-push.js";

/** Test fixtures only: a throwaway P-256 keypair generated in-process.
 *  Production VAPID credentials are provisioned by the owner as env
 *  secrets; no real key material is ever committed (Fase 08, F08-009). */
function vapidEnv() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string; y: string };
  return {
    AION_WEB_PUSH_ENABLED: "1",
    AION_WEB_PUSH_VAPID_JWK: JSON.stringify({ kty: "EC", crv: "P-256", d: jwk.d, x: jwk.x, y: jwk.y }),
    AION_WEB_PUSH_ENDPOINT_KEY: randomBytes(32).toString("base64url"),
    AION_WEB_PUSH_CONTACT: "mailto:operator@example.com",
  };
}

describe("supportedPushEndpoint — exact-origin allowlist", () => {
  it("accepts the FCM and Apple Web Push forms", () => {
    expect(supportedPushEndpoint("https://fcm.googleapis.com/fcm/send/" + "a".repeat(24))?.origin)
      .toBe("https://fcm.googleapis.com");
    expect(supportedPushEndpoint("https://web.push.apple.com/" + "A".repeat(24))?.origin)
      .toBe("https://web.push.apple.com");
  });

  it("rejects lookalikes, credentials, ports, queries and plain http", () => {
    const token = "a".repeat(24);
    for (const bad of [
      "http://fcm.googleapis.com/fcm/send/" + token,
      "https://fcm.googleapis.com.evil.example/fcm/send/" + token,
      "https://user:pass@fcm.googleapis.com/fcm/send/" + token,
      "https://fcm.googleapis.com:8443/fcm/send/" + token,
      "https://fcm.googleapis.com/fcm/send/" + token + "?x=1",
      "https://fcm.googleapis.com/fcm/send/short",
      "https://example.com/fcm/send/" + token,
      "https://web.push.apple.com.evil.example/" + token,
    ]) {
      expect(supportedPushEndpoint(bad), bad).toBeNull();
    }
  });
});

describe("configuredWebPush — env-gated VAPID composition", () => {
  it("composes a config whose public key matches the provisioned JWK", () => {
    const env = vapidEnv();
    const config = configuredWebPush(env);
    expect(config).not.toBeNull();
    const jwk = JSON.parse(env.AION_WEB_PUSH_VAPID_JWK) as { x: string; y: string };
    const expectedPublic = Buffer.concat([
      Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url"),
    ]).toString("base64url");
    expect(config?.publicKey).toBe(expectedPublic);
    expect(config?.subject).toBe("mailto:operator@example.com");
  });

  it("stays disabled without the explicit flag", () => {
    const env = vapidEnv();
    expect(configuredWebPush({ ...env, AION_WEB_PUSH_ENABLED: "0" })).toBeNull();
    expect(configuredWebPush({})).toBeNull();
  });

  it("fails closed on a JWK whose public half does not match the private half", () => {
    const env = vapidEnv();
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey
      .export({ format: "jwk" }) as { x: string; y: string };
    const jwk = JSON.parse(env.AION_WEB_PUSH_VAPID_JWK) as Record<string, string>;
    expect(configuredWebPush({ ...env, AION_WEB_PUSH_VAPID_JWK: JSON.stringify({ ...jwk, x: other.x, y: other.y }) }))
      .toBeNull();
  });

  it("fails closed on a malformed endpoint key or contact", () => {
    const env = vapidEnv();
    expect(configuredWebPush({ ...env, AION_WEB_PUSH_ENDPOINT_KEY: "not-base64url!!" })).toBeNull();
    expect(configuredWebPush({ ...env, AION_WEB_PUSH_ENDPOINT_KEY: randomBytes(16).toString("base64url") })).toBeNull();
    expect(configuredWebPush({ ...env, AION_WEB_PUSH_CONTACT: "operator@example.com" })).toBeNull();
    expect(configuredWebPush({ ...env, AION_WEB_PUSH_VAPID_JWK: "{broken" })).toBeNull();
  });
});
