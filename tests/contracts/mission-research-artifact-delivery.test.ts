import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AuthPool } from "../../src/server/auth/identity.js";
import { advanceCognitiveMission } from "../../src/server/missions/cognitive-mission.js";
import type { MissionTool } from "../../src/server/missions/mission-tool-contract.js";

vi.mock("../../src/server/chat/events.js", () => ({
  lockConversation: async () => true,
  appendConversationEvent: async () => undefined,
}));

const id = "00000000-0000-4000-8000-000000000001";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

// One mission, three legs: a cognitive RESEARCH step, an ARTIFACT tool step
// that turns the research into a PDF, and a WORKSPACE_WRITE tool step that
// delivers to Drive. The delivery may only prepare after the artifact step
// is DONE and its staged receipt verifies — and a resumed advance must not
// prepare anything twice.
const researchText = JSON.stringify(["Parágrafo um da pesquisa", "Parágrafo dois da pesquisa"]);
const artifact: MissionTool = { kind: "artifact", format: "pdf", name: "pesquisa.pdf", instruction: "Gerar o PDF da pesquisa" };
const delivery: MissionTool = {
  kind: "workspace_write",
  input: { action: "drive.createText", folderId: "folder-123", name: "entrega.txt", text: "Pesquisa concluída e arquivada." },
};
const graph = [
  { key: "research", kind: "COGNITIVE", dependsOn: [] },
  { key: "produce", kind: "TOOL", dependsOn: ["research"] },
  { key: "deliver", kind: "TOOL", dependsOn: ["produce"] },
];

type StepRow = { id: string; step_key: string; kind: string; status: string; output_ref: string | null; input_ref: string };

function harness(produceDone: { receipt: unknown; manifestReceipt?: unknown } | null) {
  // What the staged checkpoint manifest holds for the artifact operation;
  // completeProduce updates it together with the step, like the runtime.
  let stagedReceipt: unknown = produceDone ? (produceDone.manifestReceipt ?? produceDone.receipt) : undefined;
  const steps: StepRow[] = [
    { id, step_key: "v1_research", kind: "COGNITIVE", status: "DONE", output_ref: id,
      input_ref: JSON.stringify({ instruction: "Pesquisar o tema", childId: id }) },
    { id: "00000000-0000-4000-8000-0000000000a1", step_key: "v1_produce", kind: "TOOL",
      status: produceDone ? "DONE" : "READY", output_ref: produceDone ? JSON.stringify(produceDone.receipt) : null,
      input_ref: JSON.stringify({ instruction: "Gerar o PDF", tool: artifact }) },
    { id: "00000000-0000-4000-8000-0000000000a2", step_key: "v1_deliver", kind: "TOOL", status: "READY", output_ref: null,
      input_ref: JSON.stringify({ instruction: "Entregar no Drive", tool: delivery }) },
  ];
  let taskVersion = 1;
  const query = vi.fn(async (sql: string, args?: unknown[]) => {
    // The fake applies the step-state writes, like the real database would,
    // so a resumed advance sees the step as WAITING instead of READY.
    if (sql.startsWith("UPDATE steps SET status='WAITING'")) {
      const step = steps.find((s) => s.id === args?.[1]);
      if (step) { step.status = "WAITING"; step.input_ref = String(args?.[2]); }
      return { rows: [] };
    }
    if (sql.startsWith("SELECT u.id")) return { rows: [{ id }] };
    if (sql.startsWith("SELECT conversation_id")) return { rows: [{ conversation_id: id }] };
    if (sql.startsWith("SELECT id,user_id,conversation_id")) return { rows: [{
      id, user_id: id, conversation_id: id, project_id: null, objective: "Pesquisar e entregar",
      acceptance: { criteria: ["Entregar a pesquisa"], revision: 0 }, active_plan_version: 1,
      version: taskVersion, fence: 1, priority: 3, status: "QUEUED",
    }] };
    if (sql.startsWith("UPDATE tasks SET status=$3,reason_code=$4,result_ref=COALESCE") && sql.endsWith("RETURNING version")) {
      expect(args?.slice(0, 2)).toEqual([id, id]);
      return { rows: [{ version: ++taskVersion }] };
    }
    if (sql.startsWith("SELECT id,planned_steps")) return { rows: [{ id, planned_steps: graph }] };
    if (sql.startsWith("SELECT id,step_key")) return { rows: steps };
    if (sql.startsWith("SELECT m.id")) return { rows: [{ id }] };
    if (sql.startsWith("SELECT segment_no")) return { rows: [{ segment_no: 1, content_text: researchText, sha256: sha(researchText) }] };
    if (sql.includes("manifest_ref")) return { rows: stagedReceipt !== undefined ? [{
      manifest_ref: JSON.stringify({ receipt: stagedReceipt, reservationId: "00000000-0000-4000-8000-0000000000ff" }),
    }] : [] };
    return { rows: [] };
  });
  const pool = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as AuthPool;
  const waiting = () => query.mock.calls.filter(([sql]) => sql.startsWith("UPDATE steps SET status='WAITING'"));
  const final = () => query.mock.calls.filter(([sql]) => sql.startsWith("UPDATE tasks SET status=$3")).at(-1);
  // Simulates the tool runtime finishing the artifact step between two
  // advances: the step lands DONE carrying its staged receipt.
  const completeProduce = (receipt: unknown) => {
    const step = steps.find((s) => s.step_key === "v1_produce");
    if (step) { step.status = "DONE"; step.output_ref = JSON.stringify(receipt); }
    stagedReceipt = receipt;
  };
  return { pool, query, waiting, final, completeProduce };
}

describe("research -> artifact -> delivery as one resumable mission (Fase 05)", () => {
  it("prepares the artifact from the verified research output and holds the delivery back", async () => {
    const h = harness(null);
    await expect(advanceCognitiveMission(h.pool, "owner", id)).resolves.toBe(true);
    const prep = h.waiting();
    expect(prep.length).toBe(1);
    const prepared = JSON.parse(String(prep[0]?.[1]?.[2])).prepared;
    expect(prepared.spec).toEqual(artifact);
    // The artifact value is the research draft itself, assembled verbatim.
    expect(prepared.value).toEqual(["Parágrafo um da pesquisa", "Parágrafo dois da pesquisa"]);
    expect(h.final()?.[1]?.slice(2, 4)).toEqual(["QUEUED", "MISSION_TOOL_PREPARED"]);
  });

  it("resumes after an interruption without duplicating work, then delivers against the verified artifact receipt", async () => {
    const receipt = {
      operationId: "00000000-0000-4000-8000-0000000000b1", kind: "artifact",
      paramsHash: "c".repeat(64), actualMicrousd: 1, proofKind: "PRIVATE_ARTIFACT_DIGEST",
      value: { id: "00000000-0000-4000-8000-0000000000b1", taskRef: id, kind: "pdf", name: "pesquisa.pdf", sha256: "e".repeat(64) },
    };
    const h = harness(null);
    // First pass prepares the artifact step; the process then "dies".
    await expect(advanceCognitiveMission(h.pool, "owner", id)).resolves.toBe(true);
    expect(h.waiting().length).toBe(1);
    // Resumed pass: nothing is ready to advance (the artifact step is
    // already prepared, the delivery still waits for it), so the advance
    // is a no-op — it prepares nothing a second time.
    await expect(advanceCognitiveMission(h.pool, "owner", id)).resolves.toBe(false);
    expect(h.waiting().length).toBe(1);
    // The artifact finishes with its staged receipt; the next pass
    // verifies that receipt before preparing the delivery.
    h.completeProduce(receipt);
    await expect(advanceCognitiveMission(h.pool, "owner", id)).resolves.toBe(true);
    expect(h.query.mock.calls.some(([sql]) => sql.includes("manifest_ref"))).toBe(true);
    const prep = h.waiting();
    expect(prep.length).toBe(2);
    const prepared = JSON.parse(String(prep[1]?.[1]?.[2])).prepared;
    expect(prepared.spec).toEqual(delivery);
    expect(h.final()?.[1]?.slice(2, 4)).toEqual(["WAITING_APPROVAL", "MISSION_TOOL_APPROVAL_REQUIRED"]);
  });

  it("blocks the whole chain when the artifact receipt does not match the staged manifest", async () => {
    const receipt = {
      operationId: "00000000-0000-4000-8000-0000000000b1", kind: "artifact",
      paramsHash: "c".repeat(64), actualMicrousd: 1, proofKind: "PRIVATE_ARTIFACT_DIGEST",
      value: { id: "00000000-0000-4000-8000-0000000000b1", taskRef: id, kind: "pdf", name: "pesquisa.pdf", sha256: "e".repeat(64) },
    };
    const tampered = { ...receipt, actualMicrousd: 999 };
    const h = harness({ receipt, manifestReceipt: tampered });
    await expect(advanceCognitiveMission(h.pool, "owner", id)).resolves.toBe(true);
    expect(h.waiting().length).toBe(0);
    expect(h.final()?.[1]?.slice(2, 4)).toEqual(["BLOCKED", "MISSION_DEPENDENCY_INTEGRITY"]);
  });
});
