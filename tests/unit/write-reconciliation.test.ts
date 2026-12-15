import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  calendarReconcileInput,
  gmailReconcileInput,
  reconcileCalendarCreate,
  reconcileGmailSend,
  verifiedCalendarCreateReceipt,
  verifiedGmailSendReceipt,
  type GmailSentCandidate,
  type WriteScope,
} from "../../src/server/integrations/workspace/hosted-write.js";
import type { CalendarEventSummary } from "../../src/server/integrations/workspace/calendar.js";
import type { AuthPool } from "../../src/server/auth/identity.js";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const operationId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const scope: WriteScope = {
  userId: "0f8fad5b-d9cb-469f-a165-70867728950e",
  sessionId: "3f6b2d5e-8f4a-4c1d-9a2b-1c0d5e6f7a8b",
  secret: "scope-secret",
};
const access = async () => "token";

const calRaw = {
  action: "calendar.create",
  event: { summary: "Sync", start: "2026-12-20T14:00:00.000Z", end: "2026-12-20T15:00:00.000Z" },
} as const;
const calInput = calendarReconcileInput.parse(calRaw);
const calEvent = (over: Partial<CalendarEventSummary> = {}): CalendarEventSummary => ({
  id: "evt1", status: "confirmed", summary: "Sync",
  start: "2026-12-20T14:00:00.000Z", end: "2026-12-20T15:00:00.000Z",
  allDay: false, attendeeCount: 0, organizerSelf: true, ...over,
});
const calProviderEvent = (over: Record<string, unknown> = {}) => ({
  id: "evt1", status: "confirmed", summary: "Sync",
  start: { dateTime: "2026-12-20T14:00:00Z" }, end: { dateTime: "2026-12-20T15:00:00Z" },
  organizer: { self: true }, ...over,
});

const gmailRaw = {
  action: "gmail.send",
  message: { to: ["ana@example.com", "bob@example.com"], cc: ["carol@example.com"], subject: "Recibo", text: "Segue o recibo." },
} as const;
const gmailInput = gmailReconcileInput.parse(gmailRaw);
const gmailCandidate = (over: Partial<GmailSentCandidate> = {}): GmailSentCandidate => ({
  id: "msg1", threadId: "thr1", labels: ["SENT"],
  to: ["ana@example.com", "bob@example.com"], cc: ["carol@example.com"], subject: "Recibo", ...over,
});

describe("verifiedCalendarCreateReceipt", () => {
  it("confirms exactly one live matching event", () => {
    const receipt = verifiedCalendarCreateReceipt([calEvent()], operationId, calInput);
    expect(receipt?.state).toBe("CONFIRMED");
    expect(receipt?.fileId).toBe("evt1");
    expect(receipt?.providerRef).toBe("primary:evt1");
    expect(receipt?.responseHash).toMatch(/^[a-f0-9]{64}$/);
  });
  it("stays uncertain on duplicates, cancellations, foreign organizers and near-matches", () => {
    expect(verifiedCalendarCreateReceipt([calEvent(), calEvent({ id: "evt2" })], operationId, calInput)).toBeNull();
    expect(verifiedCalendarCreateReceipt([calEvent({ status: "cancelled" })], operationId, calInput)).toBeNull();
    expect(verifiedCalendarCreateReceipt([calEvent({ organizerSelf: false })], operationId, calInput)).toBeNull();
    expect(verifiedCalendarCreateReceipt([calEvent({ end: "2026-12-20T15:30:00.000Z" })], operationId, calInput)).toBeNull();
    expect(verifiedCalendarCreateReceipt([], operationId, calInput)).toBeNull();
  });
});

describe("verifiedGmailSendReceipt", () => {
  it("confirms the unique sent message with the exact recipient sets and subject", () => {
    const receipt = verifiedGmailSendReceipt([gmailCandidate()], operationId, gmailInput);
    expect(receipt?.fileId).toBe("msg1");
    expect(receipt?.providerRef).toBe("thr1");
  });
  it("accepts the deterministic encoded-word subject form", () => {
    const input = gmailReconcileInput.parse({ action: "gmail.send", message: { to: "ana@example.com", subject: "Reunião", text: "x" } });
    const encoded = "=?UTF-8?B?" + Buffer.from("Reunião", "utf8").toString("base64") + "?=";
    const candidate = gmailCandidate({ to: ["ana@example.com"], cc: [], subject: encoded });
    expect(verifiedGmailSendReceipt([candidate], operationId, input)?.fileId).toBe("msg1");
  });
  it("stays uncertain on duplicates, non-sent mail and recipient drift", () => {
    expect(verifiedGmailSendReceipt([gmailCandidate(), gmailCandidate({ id: "msg2" })], operationId, gmailInput)).toBeNull();
    expect(verifiedGmailSendReceipt([gmailCandidate({ labels: ["INBOX"] })], operationId, gmailInput)).toBeNull();
    expect(verifiedGmailSendReceipt([gmailCandidate({ cc: [] })], operationId, gmailInput)).toBeNull();
    expect(verifiedGmailSendReceipt([gmailCandidate({ subject: "Outro" })], operationId, gmailInput)).toBeNull();
  });
});

type Row = { status: string; payload_hash: string; response_ref: string | null };
function fakePool(row: Row | null, settle = true) {
  const clientQuery = vi.fn(async (sql: string) => {
    if (sql.includes("UPDATE api_idempotency")) return { rows: settle ? [{ request_id: operationId }] : [] };
    return { rows: [] };
  });
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("FROM api_idempotency")) return { rows: row ? [row] : [] };
      return { rows: [] };
    }),
    connect: async () => ({ query: clientQuery, release: () => undefined }),
  } as unknown as AuthPool;
  return { pool, clientQuery };
}
const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
afterEach(() => { vi.unstubAllGlobals(); });

describe("reconcileCalendarCreate (Fase 05)", () => {
  it("settles an UNCERTAIN create when the read-back finds the event", async () => {
    const { pool, clientQuery } = fakePool({ status: "UNCERTAIN", payload_hash: sha(JSON.stringify(calInput)), response_ref: null });
    const fetchMock = vi.fn(async () => jsonResponse({ items: [calProviderEvent()] }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await reconcileCalendarCreate(pool, scope, operationId, calRaw, access);
    expect(result.state).toBe("CONFIRMED");
    expect(result.receipt?.fileId).toBe("evt1");
    expect(clientQuery.mock.calls.some(([sql]) => sql.includes("INSERT INTO audit_events") && sql.includes("WORKSPACE_WRITE_RECONCILED"))).toBe(true);
  });
  it("leaves the effect UNCERTAIN and writes nothing when no event matches", async () => {
    const { pool, clientQuery } = fakePool({ status: "UNCERTAIN", payload_hash: sha(JSON.stringify(calInput)), response_ref: null });
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ items: [] })));
    const result = await reconcileCalendarCreate(pool, scope, operationId, calRaw, access);
    expect(result).toEqual({ state: "UNCERTAIN", receipt: null });
    expect(clientQuery.mock.calls.some(([sql]) => sql.includes("UPDATE api_idempotency"))).toBe(false);
  });
  it("returns the stored receipt for a CONFIRMED record without calling the provider", async () => {
    const stored = { state: "CONFIRMED", fileId: "evt9", providerRef: "primary:evt9", responseHash: "b".repeat(64) };
    const { pool } = fakePool({ status: "CONFIRMED", payload_hash: sha(JSON.stringify(calInput)), response_ref: JSON.stringify(stored) });
    const fetchMock = vi.fn(async () => jsonResponse({ items: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await reconcileCalendarCreate(pool, scope, operationId, calRaw, access);
    expect(result).toEqual({ state: "CONFIRMED", receipt: stored });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("denies a reconcile bound to a different payload", async () => {
    const { pool } = fakePool({ status: "UNCERTAIN", payload_hash: sha("other"), response_ref: null });
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ items: [] })));
    await expect(reconcileCalendarCreate(pool, scope, operationId, calRaw, access)).rejects.toThrow("DENIED");
  });
});

describe("reconcileGmailSend (Fase 05)", () => {
  const metadata = {
    id: "msg1", threadId: "thr1", labelIds: ["SENT"],
    payload: { headers: [
      { name: "To", value: "ana@example.com, bob@example.com" },
      { name: "Cc", value: "carol@example.com" },
      { name: "Subject", value: "Recibo" },
    ] },
  };
  it("settles an UNCERTAIN send when the unique sent message matches", async () => {
    const { pool } = fakePool({ status: "UNCERTAIN", payload_hash: sha(JSON.stringify(gmailInput)), response_ref: null });
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/messages?") || u.endsWith("/messages")) return jsonResponse({ messages: [{ id: "msg1", threadId: "thr1" }] });
      return jsonResponse(metadata);
    }));
    const result = await reconcileGmailSend(pool, scope, operationId, gmailRaw, access);
    expect(result.state).toBe("CONFIRMED");
    expect(result.receipt?.fileId).toBe("msg1");
  });
  it("stays UNCERTAIN when two identical sent messages exist", async () => {
    const { pool, clientQuery } = fakePool({ status: "UNCERTAIN", payload_hash: sha(JSON.stringify(gmailInput)), response_ref: null });
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/messages?") || u.endsWith("/messages"))
        return jsonResponse({ messages: [{ id: "msg1", threadId: "thr1" }, { id: "msg2", threadId: "thr2" }] });
      const id = u.endsWith("msg2") ? "msg2" : "msg1";
      return jsonResponse({ ...metadata, id, threadId: id === "msg2" ? "thr2" : "thr1" });
    }));
    const result = await reconcileGmailSend(pool, scope, operationId, gmailRaw, access);
    expect(result).toEqual({ state: "UNCERTAIN", receipt: null });
    expect(clientQuery.mock.calls.some(([sql]) => sql.includes("UPDATE api_idempotency"))).toBe(false);
  });
});
