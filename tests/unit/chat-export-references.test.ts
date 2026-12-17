import { beforeEach, describe, expect, it, vi } from "vitest";
import { consumeChatExport } from "../../src/server/artifacts/chat-export.js";
import type { AuthPool } from "../../src/server/auth/identity.js";
import { readChatSegments } from "../../src/server/chat/segments.js";
import { produce, produceChatJsonExport } from "../../src/server/artifacts/delivery.js";
import { openExternalReferenceForExport, type ExternalReadOptions } from "../../src/server/queue/approved-external-read.js";

vi.mock("../../src/server/artifacts/delivery.js", () => ({ produce: vi.fn(), produceChatJsonExport: vi.fn() }));
vi.mock("../../src/server/artifacts/flags.js", () => ({ exportEnabled: () => true }));
vi.mock("../../src/server/chat/segments.js", () => ({ readChatSegments: vi.fn() }));
vi.mock("../../src/server/queue/approved-external-read.js", () => ({ openExternalReferenceForExport: vi.fn() }));

const m = { id: "message", task_id: "task", version: 4, generation_id: "generation" };
const options: ExternalReadOptions = {
  ownerSub: "subject",
  origin: "https://aion-agent.netlify.app",
  secret: "s".repeat(32),
  env: {},
};
const pool = (query: ReturnType<typeof vi.fn>) => ({ query }) as unknown as AuthPool;

function claimQuery(hasExternalRead=false) {
  const projected={...m,has_external_read:hasExternalRead};
  return vi.fn()
    .mockResolvedValueOnce({ rows: [{ id: "outbox", user_id: "owner", aggregate_id: "artifact", delivery_count: 1, payload: { message: m.id, kind: "pdf", version: m.version, generation: m.generation_id } }] })
    .mockResolvedValueOnce({ rows: [projected] })
    .mockResolvedValueOnce({ rows: [projected] })
    .mockResolvedValue({ rows: [] });
}

beforeEach(() => { vi.clearAllMocks(); });

describe("chat export with private external references (Fases 02-03)", () => {
  it("appends the re-verified reference as a delimited section", async () => {
    vi.mocked(readChatSegments).mockResolvedValueOnce({ kind: "PAGE", status: "COMPLETE", after: 1, hasMore: false, generationId: m.generation_id, segments: [{ segmentNo: 1, text: "resposta", sha256: "fixture", bytes: 8 }] });
    vi.mocked(openExternalReferenceForExport).mockResolvedValueOnce({ action: "gmail.list", text: "{\"result\":1}", hash: "a".repeat(64) });
    const query = claimQuery(true);
    await consumeChatExport(pool(query), "subject", options);
    expect(openExternalReferenceForExport).toHaveBeenCalledWith(expect.anything(), "owner", m.task_id, options);
    expect(produce).toHaveBeenCalledWith(expect.anything(), "owner",
      expect.objectContaining({ value: [expect.stringContaining("Referências externas privadas")] }), null);
    const value = vi.mocked(produce).mock.calls[0]?.[2] as { value: string[] };
    expect(value.value[0]).toContain("resposta");
    expect(value.value[0]).toContain("Ação: gmail.list");
    expect(value.value[0]).toContain("SHA-256: " + "a".repeat(64));
    expect(query.mock.calls.at(-1)?.[0]).toContain("published_at=now()");
  });

  it("exports exactly as before when the answer has no external reference", async () => {
    vi.mocked(readChatSegments).mockResolvedValueOnce({ kind: "PAGE", status: "COMPLETE", after: 1, hasMore: false, generationId: m.generation_id, segments: [{ segmentNo: 1, text: "resposta", sha256: "fixture", bytes: 8 }] });
    const query = claimQuery();
    await consumeChatExport(pool(query), "subject", options);
    expect(openExternalReferenceForExport).not.toHaveBeenCalled();
    expect(produce).toHaveBeenCalledWith(expect.anything(), "owner",
      expect.objectContaining({ value: ["resposta"] }), null);
  });

  it("fails closed: no artifact is produced when the reference cannot be re-verified", async () => {
    vi.mocked(readChatSegments).mockResolvedValueOnce({ kind: "PAGE", status: "COMPLETE", after: 1, hasMore: false, generationId: m.generation_id, segments: [{ segmentNo: 1, text: "resposta", sha256: "fixture", bytes: 8 }] });
    vi.mocked(openExternalReferenceForExport).mockRejectedValueOnce(new Error("EXPORT_REFERENCE_UNAVAILABLE"));
    const query = claimQuery(true);
    await consumeChatExport(pool(query), "subject", options);
    expect(produce).not.toHaveBeenCalled();
    expect(produceChatJsonExport).not.toHaveBeenCalled();
    expect(query.mock.calls.at(-1)?.[0]).toContain("ARTIFACT_EXPORT_INCOMPLETE");
  });

  it("does not consult the reference path at all when the verifier is not composed", async () => {
    vi.mocked(readChatSegments).mockResolvedValueOnce({ kind: "PAGE", status: "COMPLETE", after: 1, hasMore: false, generationId: m.generation_id, segments: [{ segmentNo: 1, text: "resposta", sha256: "fixture", bytes: 8 }] });
    const query = claimQuery();
    await consumeChatExport(pool(query), "subject");
    expect(openExternalReferenceForExport).not.toHaveBeenCalled();
    expect(produce).toHaveBeenCalledWith(expect.anything(), "owner",
      expect.objectContaining({ value: ["resposta"] }), null);
  });
});
