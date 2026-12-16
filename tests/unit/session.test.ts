import { describe, expect, it } from "vitest";
import {
  SESSION_IDLE_TTL_MS,
  InMemorySessionStore,
  SESSION_COOKIE_NAME,
  createSession,
  csrfRequired,
  hasRecentReauth,
  issueCsrfToken,
  parseSessionCookie,
  revokeSession,
  rotateSessions,
  validateSession,
  verifyCsrfToken,
} from "@server/auth/session.js";

const SECRET = "fixture-session-secret";
const T0 = 1_700_000_000_000;

describe("sessions (F01-T04/T05)", () => {
  it("stores only the token hash; the raw token never appears in the store", async () => {
    const store = new InMemorySessionStore();
    const { token, session } = await createSession(store, {
      userId: "user_1",
      now: T0,
      secureSecret: SECRET,
    });
    expect(session.tokenHash).not.toBe(token);
    expect(JSON.stringify(store.dump())).not.toContain(token);
    expect(session.expiresAt - session.createdAt).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("cookie carries the __Host- prefix contract", async () => {
    const store = new InMemorySessionStore();
    const { cookie, token } = await createSession(store, {
      userId: "user_1",
      now: T0,
      secureSecret: SECRET,
    });
    expect(cookie.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true);
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).not.toContain("Domain=");
    expect(parseSessionCookie(cookie.split(";")[0]!)).toBe(token);
  });

  it("validates, then rejects after revoke and after idle expiry", async () => {
    const store = new InMemorySessionStore();
    const { token, session } = await createSession(store, {
      userId: "user_1",
      now: T0,
      secureSecret: SECRET,
    });
    const okRes = await validateSession(store, token, T0 + 1000);
    expect(okRes.ok).toBe(true);

    const idle = await validateSession(store, token, T0 + SESSION_IDLE_TTL_MS + 1);
    expect(idle.ok).toBe(false);

    await revokeSession(store, session, T0 + 2000);
    const afterRevoke = await validateSession(store, token, T0 + 3000);
    expect(afterRevoke.ok).toBe(false);
  });

  it("rotation invalidates every previous session of the user", async () => {
    const store = new InMemorySessionStore();
    const first = await createSession(store, { userId: "user_1", now: T0, secureSecret: SECRET });
    await rotateSessions(store, "user_1", T0 + 1000);
    const res = await validateSession(store, first.token, T0 + 2000);
    expect(res.ok).toBe(false);
  });

  it("reauth window is 5 minutes", async () => {
    const store = new InMemorySessionStore();
    const { session } = await createSession(store, {
      userId: "user_1",
      now: T0,
      authenticatedAt: T0,
      secureSecret: SECRET,
    });
    const ordinary=await createSession(store,{userId:"user_1",now:T0,secureSecret:SECRET});
    expect(hasRecentReauth(ordinary.session,T0)).toBe(false);
    expect(hasRecentReauth(session, T0 + 4 * 60 * 1000)).toBe(true);
    expect(hasRecentReauth(session, T0 + 6 * 60 * 1000)).toBe(false);
  });
});

describe("CSRF (F01-T05)", () => {
  it("token is bound to the session and fails for another session", async () => {
    const store = new InMemorySessionStore();
    const a = await createSession(store, { userId: "user_1", now: T0, secureSecret: SECRET });
    const b = await createSession(store, { userId: "user_1", now: T0, secureSecret: SECRET });
    const tokenA = issueCsrfToken(SECRET, a.session.id);
    expect(verifyCsrfToken(SECRET, a.session.id, tokenA)).toBe(true);
    expect(verifyCsrfToken(SECRET, b.session.id, tokenA)).toBe(false);
    expect(verifyCsrfToken(SECRET, a.session.id, null)).toBe(false);
    expect(verifyCsrfToken(SECRET, a.session.id, "garbage")).toBe(false);
  });

  it("safe methods are exempt; mutations are not", () => {
    expect(csrfRequired("GET")).toBe(false);
    expect(csrfRequired("HEAD")).toBe(false);
    expect(csrfRequired("OPTIONS")).toBe(false);
    expect(csrfRequired("POST")).toBe(true);
    expect(csrfRequired("DELETE")).toBe(true);
  });
});
