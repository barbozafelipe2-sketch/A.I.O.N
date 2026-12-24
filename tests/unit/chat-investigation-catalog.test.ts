import {describe,expect,it} from "vitest";
import {selectChatReadInvocation,investigationChatCatalogVersion,semanticChatCatalogVersion,investigationRequestReceipt} from "../../src/server/chat/read-tools.js";
import {investigationOffer,investigationKey,parseInvestigationRequest,investigationToolIds} from "../../src/server/chat/investigation-contract.js";
import {canContinueChatDecision,canContinueInvestigationDecision,investigationNoProgress} from "../../src/server/queue/chat-turn-limits.js";
import {resolveRegisteredTool} from "../../src/server/queue/tool-registry.js";
import type {BrainStepOutput} from "../../src/server/models/brain-adapter.js";
const id="11111111-1111-4111-8111-111111111111";
function call(toolId:string,args:Record<string,unknown>):BrainStepOutput{return {operationId:id,status:"COMPLETE",startedAt:"2026-01-01T00:00:00Z",finishReason:"TOOL_PROPOSAL",contentSegments:[],proposals:[],toolCalls:[{toolId,schemaVersion:"1",args}]};}
describe("investigation registered on the durable chat proposal channel",()=>{
  it("registers each investigation schema without granting arbitrary repo, branch, token or URL operations",()=>{
    const [repo,web,skill,note]=investigationToolIds;
    for(const [tool,args] of [[repo,{action:"tree",offset:50}],[web,{url:"https://example.org/source"}],[skill,{action:"list",query:"audit"}],[note,{goal:"Check file"}]] as const){
      expect(investigationOffer(tool).schema).toMatchObject({type:"object"});
      expect(resolveRegisteredTool({toolId:tool,schemaVersion:"1",args},"BRAIN_PROPOSAL")).toBeTruthy();
      expect(selectChatReadInvocation(call(tool,args),investigationChatCatalogVersion)?.investigation).toBeTruthy();
      expect(selectChatReadInvocation(call(tool,args),semanticChatCatalogVersion)).toBeNull();
      expect(resolveRegisteredTool({toolId:tool,schemaVersion:"1",args},"MISSION_STEP")).toBeNull();
    }
    expect(selectChatReadInvocation(call(repo,{action:"file",path:"src/a.ts",repo:"other/private"}),investigationChatCatalogVersion)).toBeNull();
    expect(selectChatReadInvocation(call(web,{url:"https://example.org",method:"POST"}),investigationChatCatalogVersion)).toBeNull();
  });
  it("separates a request receipt from execution evidence and normalizes duplicate pagination",()=>{
    const idTool=investigationToolIds[0],a=parseInvestigationRequest(idTool,{action:"tree"})!,b=parseInvestigationRequest(idTool,{action:"tree",offset:0,limit:50})!;
    expect(investigationKey(idTool,a)).toBe(investigationKey(idTool,b));
    expect(investigationKey(idTool,a)).not.toBe(investigationKey(idTool,parseInvestigationRequest(idTool,{action:"tree",offset:50})!));
    const record=investigationRequestReceipt(id,id,idTool,a);
    expect(JSON.parse(record.slice("AION_CHAT_TOOL_V1:".length))).toMatchObject({toolId:idTool,taskId:id,conversationId:id,investigation:a,rows:[]});
    expect(record).not.toContain("READ_COMPLETE");
  });
  it("keeps ordinary chat bounded but lets productive investigations cross six decisions; notes alone cannot keep it alive",()=>{
    expect(canContinueChatDecision(6)).toBe(false);
    expect(canContinueInvestigationDecision(7)).toBe(true);
    expect(canContinueInvestigationDecision(119)).toBe(true);
    expect(canContinueInvestigationDecision(120)).toBe(false);
    const no={kind:"web" as const,value:{status:"UNAVAILABLE"}},yes={kind:"web" as const,value:{status:"READ"}},note={kind:"memory" as const,value:{status:"SAVED"}};
    expect(investigationNoProgress([no,no,no,yes])).toBe(false);
    expect(investigationNoProgress([no,note,no,note])).toBe(true);
  });
});
