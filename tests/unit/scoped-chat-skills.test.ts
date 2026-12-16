import {describe,expect,it,vi} from "vitest";
import type {AuthClient} from "../../src/server/auth/identity.js";
import type {BrainStepOutput} from "../../src/server/models/brain-adapter.js";
import {chatReadCatalogVersion,executeScopedChatSkill,scopedSkillCatalogVersion,selectChatReadTool} from "../../src/server/chat/read-tools.js";
import {readContextAnchor,readRoutineStatus} from "../../src/server/skills/native-contracts.js";

describe("scoped native chat contracts",()=>{
  const id="11111111-1111-4111-8111-111111111111";
  const call=(args:Record<string,unknown>):BrainStepOutput=>({
    operationId:id,status:"COMPLETE",startedAt:"2026-01-01T00:00:00Z",finishReason:"TOOL_PROPOSAL",
    contentSegments:[],proposals:[],toolCalls:[{toolId:"aion_skill_budget_status",schemaVersion:"1",args}]
  });
  it("only accepts argument-free calls under the extended catalog",()=>{
    expect(selectChatReadTool(call({}),scopedSkillCatalogVersion)).toBe("aion_skill_budget_status");
    expect(selectChatReadTool(call({}),chatReadCatalogVersion)).toBeNull();
    expect(selectChatReadTool(call({userId:id}),scopedSkillCatalogVersion)).toBeNull();
  });
  it("performs no query without an exact offered tool binding",async()=>{
    const query=vi.fn();
    const db={query} as unknown as AuthClient;
    expect(await executeScopedChatSkill(db,id,id,id,"aion_skill_budget_status",undefined)).toBeNull();
    expect(await executeScopedChatSkill(db,id,id,id,"aion_skill_budget_status",{toolId:"aion_skill_routine_status",approvalRef:id,version:1})).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
  it("blocks the thirteenth combined call before reading a contract",async()=>{
    const query=vi.fn().mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[{count:12}]});
    const db={query} as unknown as AuthClient;
    expect(await executeScopedChatSkill(db,id,id,id,"aion_skill_budget_status",{toolId:"aion_skill_budget_status",approvalRef:id,version:1})).toBeNull();
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[0]).toContain("SKILL_USED");
  });
  it("pins routines to account scope and anchors to the exact account conversation",async()=>{
    const query=vi.fn().mockResolvedValue({rows:[]});
    const db={query} as unknown as AuthClient;
    expect(await readRoutineStatus(db,id,true)).toEqual({routines:[]});
    expect(query.mock.calls[0]?.[0]).toContain("project_id IS NULL");
    expect(query.mock.calls[0]?.[1]).toEqual([id,true]);
    expect(await readContextAnchor(db,id,id)).toEqual({anchor:null});
    expect(query.mock.calls[1]?.[0]).toContain("conversation_id = $2 AND project_id IS NOT DISTINCT FROM $3::uuid");
    expect(query.mock.calls[1]?.[1]).toEqual([id,id,null]);
  });
});
