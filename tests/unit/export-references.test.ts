import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openExternalReferenceForExport,
  storedExternalConsent,
  type ExternalReadOptions,
} from "../../src/server/queue/approved-external-read.js";
import type { AuthPool } from "../../src/server/auth/identity.js";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const user = "0f8fad5b-d9cb-469f-a165-70867728950e";
const task = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const sessionId = "3f6b2d5e-8f4a-4c1d-9a2b-1c0d5e6f7a8b";
const ciphertext = "ciphertext-v1";
const receiptText = JSON.stringify({
  action: "gmail.list",
  trust: "UNTRUSTED_EXTERNAL_DATA",
  result: { messages: [{ id: "m1", subject: "Recibo" }] },
});

function consent(expiresAt: number) {
  return storedExternalConsent.parse({
    input: { action: "gmail.list", maxResults: 5 },
    allowModelAccess: true,
    sessionId,
    expiresAt,
  });
}

type Rows = { rows: unknown[] };
function fakeDb(fixture: {
  consent?: unknown;
  receipt?: { payload_hash: string; status: string; response_ref: string | null } | null;
  session?: boolean;
  ciphertext?: string | null;
}) {
  const calls: string[] = [];
  const query = vi.fn(async (sql: string) => {
    calls.push(sql);
    if (sql.includes("acceptance->'externalRead'"))
      return { rows: fixture.consent === undefined ? [] : [{ value: fixture.consent }] } as Rows;
    if (sql.includes("FROM api_idempotency"))
      return { rows: fixture.receipt ? [fixture.receipt] : [] } as Rows;
    if (sql.includes("FROM sessions"))
      return { rows: fixture.session === false ? [] : [{ id: sessionId }] } as Rows;
    if (sql.includes("FROM oauth_credentials"))
      return { rows: fixture.ciphertext === null || fixture.ciphertext === undefined ? [] : [{ ciphertext: fixture.ciphertext }] } as Rows;
    throw new Error("unexpected query: " + sql);
  });
  return { pool: { query } as unknown as AuthPool, calls };
}

function receiptFor(c: ReturnType<typeof consent>, overrides: Partial<{ payload_hash: string; status: string; response_ref: string | null }> = {}) {
  return {
    payload_hash: sha(JSON.stringify(c)),
    status: "CONFIRMED",
    response_ref: JSON.stringify({ text: receiptText, hash: sha(receiptText), credentialHash: sha(ciphertext) }),
    ...overrides,
  };
}

const options: ExternalReadOptions = {
  ownerSub: "owner-sub",
  origin: "https://aion-agent.netlify.app",
  secret: "s".repeat(32),
  keys: JSON.stringify({ v1: Buffer.alloc(32, 7).toString("base64") }),
  env: { AION_CHAT_EXTERNAL_READS_ENABLED: "1", AION_INTEGRATION_READS_ENABLED: "1" },
};

beforeEach(() => {
  process.env.AION_GMAIL_ENABLED = "true";
  process.env.AION_GMAIL_CLIENT_ID = "client-id";
  process.env.AION_GMAIL_CLIENT_SECRET = "fixture-client-secret";
  process.env.OAUTH_ACTIVE_VERSION = "v1";
});
afterEach(() => {
  delete process.env.AION_GMAIL_ENABLED;
  delete process.env.AION_GMAIL_CLIENT_ID;
  delete process.env.AION_GMAIL_CLIENT_SECRET;
  delete process.env.OAUTH_ACTIVE_VERSION;
});

describe("openExternalReferenceForExport (Fases 02-03, mesma política de acesso)", () => {
  it("returns null when the task carries no external-read consent, without touching the receipt store", async () => {
    const { pool, calls } = fakeDb({});
    await expect(openExternalReferenceForExport(pool, user, task, options)).resolves.toBeNull();
    expect(calls.some((sql) => sql.includes("api_idempotency"))).toBe(false);
  });

  it("opens the reference when consent, receipt and live credential all still verify", async () => {
    const c = consent(Date.now() + 600_000);
    const { pool } = fakeDb({ consent: c, receipt: receiptFor(c), ciphertext });
    await expect(openExternalReferenceForExport(pool, user, task, options)).resolves.toEqual({
      action: "gmail.list",
      text: receiptText,
      hash: sha(receiptText),
    });
  });

  it("fails closed when the confirmed receipt is missing", async () => {
    const c = consent(Date.now() + 600_000);
    const { pool } = fakeDb({ consent: c, receipt: null, ciphertext });
    await expect(openExternalReferenceForExport(pool, user, task, options))
      .rejects.toThrow("EXPORT_REFERENCE_UNAVAILABLE");
  });

  it("fails closed when the receipt is not CONFIRMED (uncertain effect)", async () => {
    const c = consent(Date.now() + 600_000);
    const { pool } = fakeDb({ consent: c, receipt: receiptFor(c, { status: "UNCERTAIN" }), ciphertext });
    await expect(openExternalReferenceForExport(pool, user, task, options))
      .rejects.toThrow("EXPORT_REFERENCE_UNAVAILABLE");
  });

  it("fails closed when the receipt is bound to a different consent (payload hash mismatch)", async () => {
    const c = consent(Date.now() + 600_000);
    const { pool } = fakeDb({ consent: c, receipt: receiptFor(c, { payload_hash: sha("other-consent") }), ciphertext });
    await expect(openExternalReferenceForExport(pool, user, task, options))
      .rejects.toThrow("EXPORT_REFERENCE_UNAVAILABLE");
  });

  it("fails closed when the stored result no longer matches its hash", async () => {
    const c = consent(Date.now() + 600_000);
    const tampered = JSON.stringify({ text: receiptText + " ", hash: sha(receiptText), credentialHash: sha(ciphertext) });
    const { pool } = fakeDb({ consent: c, receipt: receiptFor(c, { response_ref: tampered }), ciphertext });
    await expect(openExternalReferenceForExport(pool, user, task, options))
      .rejects.toThrow("EXPORT_REFERENCE_UNAVAILABLE");
  });

  it("fails closed when the credential rotated after the read (receipt credential is stale)", async () => {
    const c = consent(Date.now() + 600_000);
    const { pool } = fakeDb({ consent: c, receipt: receiptFor(c), ciphertext: "ciphertext-v2-rotated" });
    await expect(openExternalReferenceForExport(pool, user, task, options))
      .rejects.toThrow("EXPORT_REFERENCE_UNAVAILABLE");
  });

  it("fails closed when the credential was revoked (no live credential row)", async () => {
    const c = consent(Date.now() + 600_000);
    const { pool } = fakeDb({ consent: c, receipt: receiptFor(c), ciphertext: null });
    await expect(openExternalReferenceForExport(pool, user, task, options))
      .rejects.toThrow("EXPORT_REFERENCE_UNAVAILABLE");
  });

  it("fails closed when the consent has expired", async () => {
    const c = consent(Date.now() - 1_000);
    const { pool } = fakeDb({ consent: c, receipt: receiptFor(c), ciphertext });
    await expect(openExternalReferenceForExport(pool, user, task, options))
      .rejects.toThrow("EXPORT_REFERENCE_UNAVAILABLE");
  });

  it("fails closed when the authorizing session is gone", async () => {
    const c = consent(Date.now() + 600_000);
    const { pool } = fakeDb({ consent: c, receipt: receiptFor(c), ciphertext, session: false });
    await expect(openExternalReferenceForExport(pool, user, task, options))
      .rejects.toThrow("EXPORT_REFERENCE_UNAVAILABLE");
  });

  it("fails closed when the feature flags are off at export time", async () => {
    const c = consent(Date.now() + 600_000);
    const { pool } = fakeDb({ consent: c, receipt: receiptFor(c), ciphertext });
    await expect(openExternalReferenceForExport(pool, user, task, { ...options, env: {} }))
      .rejects.toThrow("EXPORT_REFERENCE_UNAVAILABLE");
  });
});
