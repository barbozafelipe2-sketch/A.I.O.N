import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AuthPool } from "../../src/server/auth/identity.js";
import { advanceCognitiveMission } from "../../src/server/missions/cognitive-mission.js";
import type { MissionTool } from "../../src/server/missions/mission-tool-contract.js";

vi.mock("../../src/server/chat/events.js", () => ({ lockConversation: async () => true }));
vi.mock("../../src/server/missions/mission-tool-runtime.js", () => ({}));
vi.mock("../../src/server/integrations/workspace/hosted-write.js", () => ({ workspaceWriteInput: z.never() }));

const id = "00000000-0000-4000-8000-000000000001";
const large = "a".repeat(110_000);
const digest = createHash("sha256").update(large).digest("hex");
const graph = [
  { key: "draft", kind: "COGNITIVE", dependsOn: [] },
  { key: "tool", kind: "TOOL", dependsOn: ["draft"] },
];
const image: MissionTool = { kind: "image", nameStem: "draft", prompt: "Illustrate the draft", slot: "image", ceiling: 1 };
const artifact: MissionTool = { kind: "artifact", format: "json", name: "draft", instruction: "Save draft" };

async function run(tool: MissionTool, valid: boolean, updateMissing = false) {
  let taskVersion = 1;
  const query = vi.fn(async (sql: string, _args?: unknown[]) => {
    if (sql.startsWith("SELECT u.id")) return { rows: [{ id }] };
    if (sql.startsWith("SELECT conversation_id")) return { rows: [{ conversation_id: id }] };
    if (sql.startsWith("SELECT id,user_id,conversation_id")) return { rows: [{
      id, user_id: id, conversation_id: id, project_id: null, objective: "Deliver draft",
      acceptance: { criteria: ["Produce draft"], revision: 0 }, active_plan_version: 1,
      version: taskVersion, fence: 1, priority: 3, status: "QUEUED",
    }] };
    if (sql.startsWith("UPDATE tasks SET status=$3,reason_code=$4,result_ref=COALESCE") && sql.endsWith("RETURNING version")) {
      expect(_args?.slice(0, 2)).toEqual([id, id]);
      return { rows: updateMissing ? [] : [{ version: ++taskVersion }] };
    }
    if (sql.startsWith("SELECT id,planned_steps")) return { rows: [{ id, planned_steps: graph }] };
    if (sql.startsWith("SELECT id,step_key")) return { rows: [
      { id, step_key: "v1_draft", kind: "COGNITIVE", status: "DONE", output_ref: id,
        input_ref: JSON.stringify({ instruction: "Draft", childId: id }) },
      { id, step_key: "v1_tool", kind: "TOOL", status: "READY",
        input_ref: JSON.stringify({ instruction: "Prepare tool", tool }) },
    ] };
    if (sql.startsWith("SELECT m.id")) return { rows: [{ id }] };
    if (sql.startsWith("SELECT segment_no")) return { rows: [{
      segment_no: 1, content_text: large, sha256: valid ? digest : "0".repeat(64),
    }] };
    return { rows: [] };
  });
  const pool = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as AuthPool;
  const result = advanceCognitiveMission(pool, "owner", id);
  if (updateMissing) {
    await expect(result).rejects.toThrow("MISSION_UPDATE_MISSING");
    const statements = query.mock.calls.map(([sql]) => sql);
    expect(statements).toContain("ROLLBACK");
    expect(statements).not.toContain("COMMIT");
    expect(statements.some(sql => sql.includes("INSERT INTO task_events"))).toBe(false);
  } else {
    await expect(result).resolves.toBe(true);
  }
  const prep = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE steps SET status='WAITING'"));
  const final = query.mock.calls.find(([sql]) => sql.startsWith("UPDATE tasks SET status=$3"));
  return { prep, final };
}

describe("large dependencies at mission tool preparation", () => {
  it("rolls back the advance instead of recording a transition when the owned task update finds no row", async () => {
    await run(image, true, true);
  });

  it("prepares the typed spec for approval without copying dependency text", async () => {
    const { prep, final } = await run(image, true);
    expect(final?.[1]?.slice(2, 4)).toEqual(["WAITING_APPROVAL", "MISSION_TOOL_APPROVAL_REQUIRED"]);
    const prepared = JSON.parse(String(prep?.[1]?.[2])).prepared;
    expect(prepared).toEqual({ spec: image, operationId: expect.any(String) });
  });

  it("still blocks invalid dependency proof and bounds inline artifact drafts", async () => {
    const invalid = await run(image, false);
    expect(invalid.prep).toBeUndefined();
    expect(invalid.final?.[1]?.slice(2, 4)).toEqual(["BLOCKED", "MISSION_DEPENDENCY_INTEGRITY"]);
    const oversized = await run(artifact, true);
    expect(oversized.prep).toBeUndefined();
    expect(oversized.final?.[1]?.slice(2, 4)).toEqual(["PARTIAL", "MISSION_CONTEXT_LIMIT"]);
  });
});
