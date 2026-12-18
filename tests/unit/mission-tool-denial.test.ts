import { expect, it, vi } from "vitest";
import { executeMissionTool, missionApprovalHash } from "../../src/server/missions/mission-tool-runtime";

const effects = vi.hoisted(() => ({
  reserve: vi.fn(),
  journal: vi.fn(),
  workspaceWrite: vi.fn(),
  produce: vi.fn(),
}));
vi.mock("../../src/server/budget/postgres-controls.js", () => ({
  PostgresControls: class { reserve = effects.reserve; },
}));
vi.mock("../../src/server/journal/blob-journal.js", () => ({
  netlifyIndependentJournal: effects.journal,
}));
vi.mock("../../src/server/integrations/workspace/hosted-write.js", async (original) => ({
  ...await original<Record<string, unknown>>(),
  executeWorkspaceWrite: effects.workspaceWrite,
}));
vi.mock("../../src/server/artifacts/delivery.js", async (original) => ({
  ...await original<Record<string, unknown>>(),
  produce: effects.produce,
}));

it.each([false, true])("checks persisted approval before any effect (chat origin: %s)", async (chatOrigin) => {
  const user = "00000000-0000-4000-8000-000000000001";
  const wake = {
    schemaVersion: 1 as const,
    taskId: "00000000-0000-4000-8000-000000000002",
    stepId: "00000000-0000-4000-8000-000000000003",
    operationId: "00000000-0000-4000-8000-000000000004",
  };
  const spec = { kind: "workspace_write" as const, input: {
    action: "drive.createText" as const, folderId: "fixture-folder", name: "fixture", text: "Synthetic",
  } };
  const prepared = { spec, operationId: wake.operationId };
  const approval = {
    approvalId: "00000000-0000-4000-8000-000000000005",
    sessionId: "00000000-0000-4000-8000-000000000006",
    expiresAt: Date.now() + 60_000,
    paramsHash: missionApprovalHash(prepared),
  };
  const conversationId = "00000000-0000-4000-8000-000000000007";
  let version = 9;
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
    if (sql.includes("SELECT c.control_epoch")) return { rows: [{ control_epoch: 1 }] };
    if (sql.includes("SELECT conversation_id FROM tasks") && sql.includes("acceptance ? 'chatOrigin'")) {
      expect(params?.slice(0, 2)).toEqual([user, wake.taskId]);
      return { rows: chatOrigin ? [{ conversation_id: conversationId }] : [] };
    }
    if (sql.includes("SELECT id FROM conversations") && sql.includes("FOR UPDATE")) {
      expect(params).toEqual([user, conversationId]);
      return { rows: [{ id: conversationId }] };
    }
    if (sql.includes("SELECT version FROM tasks") && sql.includes("acceptance ? 'chatOrigin'")) {
      expect(params?.slice(0, 3)).toEqual([user, wake.taskId, conversationId]);
      expect(version).toBe(10);
      return { rows: [{ version }] };
    }
    if (sql.includes("INSERT INTO conversation_events")) {
      expect(params).toEqual([user, conversationId, "TASK_MISSION_UPDATED", wake.taskId, version]);
      return { rows: [] };
    }
    if (sql.includes("SELECT t.id,t.project_id,t.deadline_at,s.id AS step_id")) return { rows: [{
      id: wake.taskId, project_id: null, step_id: wake.stepId,
      input_ref: JSON.stringify({ instruction: "Save fixture", tool: spec, prepared: { ...prepared, approval } }),
    }] };
    if (sql.includes("SELECT a.id FROM approvals")) {
      expect(params?.slice(0, 4)).toEqual([approval.approvalId, user, wake.taskId, wake.operationId]);
      return { rows: [] }; // SQL found no currently valid approval.
    }
    if (sql.includes("UPDATE tasks SET status='WAITING_APPROVAL'") && sql.includes("version=version+1")) {
      expect(params).toEqual([user, wake.taskId]);
      version++;
      return { rows: [] };
    }
    throw new Error("Unexpected SQL path");
  });
  const release = vi.fn();
  const rt = {
    authPool: { connect: async () => ({ query, release }) },
    config: {},
  } as unknown as Parameters<typeof executeMissionTool>[0];
  await expect(executeMissionTool(rt, user, wake, {
    AION_MISSION_TOOLS_ENABLED: "1",
    AION_INTEGRATION_WRITES_ENABLED: "1",
    AION_MISSION_WORKSPACE_ZERO_COST_HOMOLOGATED: "1",
  })).resolves.toBe(false);
  expect(query.mock.calls.some(([sql]) => sql.includes("SELECT a.id FROM approvals"))).toBe(true);
  expect(query.mock.calls.some(([sql]) => sql.includes("status='WAITING_APPROVAL'"))).toBe(true);
  const statements = query.mock.calls.map(([sql]) => sql);
  const eventAt = statements.findIndex((sql) => sql.includes("INSERT INTO conversation_events"));
  expect(statements.filter((sql) => sql.includes("INSERT INTO conversation_events"))).toHaveLength(chatOrigin ? 1 : 0);
  if (chatOrigin) {
    const lockAt = statements.findIndex((sql) => sql.includes("SELECT id FROM conversations"));
    const stateAt = statements.findIndex((sql) => sql.includes("UPDATE tasks SET status='WAITING_APPROVAL'"));
    expect(lockAt).toBeGreaterThan(statements.findIndex((sql) => sql.includes("SELECT c.control_epoch")));
    expect(stateAt).toBeGreaterThan(lockAt);
    expect(eventAt).toBeGreaterThan(stateAt);
    expect(eventAt).toBeLessThan(statements.indexOf("COMMIT"));
  }
  expect(release).toHaveBeenCalledOnce();
  expect(effects.reserve).not.toHaveBeenCalled();
  expect(effects.journal).not.toHaveBeenCalled();
  expect(effects.workspaceWrite).not.toHaveBeenCalled();
  expect(effects.produce).not.toHaveBeenCalled();
});

import {missionTool,missionApprovalCeiling,missionImageQuote,needsApproval} from "../../src/server/missions/mission-tool-contract.js";
it("binds image approval to the exact prompt, slot and positive ceiling",()=>{
  const spec=missionTool.parse({kind:"image",nameStem:"poster",prompt:"Synthetic poster",slot:"approved-image",ceiling:45000});
  const operationId="00000000-0000-4000-8000-000000000004";
  expect(needsApproval(spec)).toBe(true);
  expect(missionApprovalCeiling(spec)).toBe(45000);
  expect(missionApprovalHash({spec,operationId})).not.toBe(missionApprovalHash({spec:missionTool.parse({...spec,ceiling:46000}),operationId}));
  expect(missionApprovalHash({spec,operationId})).not.toBe(missionApprovalHash({spec:missionTool.parse({...spec,prompt:"other"}),operationId}));
  expect(missionImageQuote({AION_FIXED_IMAGE_MICROUSD:"45000"},"approved-image")).toBeNull();
  expect(missionImageQuote({AION_FIXED_IMAGE_MICROUSD:"45000",AION_MISSION_IMAGE_ENABLED:"1",AION_IMAGE_HOMOLOGATED:"1",AION_F07_ARTIFACTS_ENABLED:"1"},"approved-image")).toEqual({slot:"approved-image",ceiling:45000});
});
