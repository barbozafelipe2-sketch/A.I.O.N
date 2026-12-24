import {describe,expect,it} from "vitest";
import {chatDecisionLimit,canContinueChatDecision,chatNoProgressLimit} from "../../src/server/queue/chat-turn-limits.js";
import {selectChatReadInvocation,semanticChatCatalogVersion,semanticSkillOffer,chatToolInvocationKey,externalRequestReceipt} from "../../src/server/chat/read-tools.js";
import {chatContractIds,resolveRegisteredTool} from "../../src/server/queue/tool-registry.js";
import {toolManifest} from "../../src/server/tools/manifest.js";
import type {BrainStepOutput} from "../../src/server/models/brain-adapter.js";
import {assertContextualPublicSearchQuery} from "../../src/shared/contracts/public-search-tool.js";
const id="11111111-1111-4111-8111-111111111111";
const call=(toolId:string,args:Record<string,unknown>):BrainStepOutput=>({operationId:id,status:"COMPLETE",startedAt:"2026-01-01T00:00:00Z",finishReason:"TOOL_PROPOSAL",
  contentSegments:[],proposals:[],toolCalls:[{toolId,schemaVersion:"1",args}]});
describe("one brain: finite semantic catalogue",()=>{
  it("reserves the final decision and rejects invalid limits",()=>{
    expect([1,2,3,4,5,6].map(v=>canContinueChatDecision(v))).toEqual([true,true,true,true,true,false]);
    expect(chatDecisionLimit("4")).toBe(4);expect(chatDecisionLimit("99")).toBe(6);
    expect(canContinueChatDecision(4,4)).toBe(false);
  });
  it("stops offering tools after two consecutive unavailable receipts",()=>{
    const unavailable={text:JSON.stringify({status:"SKILL_RESULT_UNAVAILABLE"})},success={text:"{}"};
    expect(chatNoProgressLimit([unavailable,unavailable])).toBe(true);
    expect(chatNoProgressLimit([unavailable,success,unavailable])).toBe(false);
  });
  it("offers approved skills through one provider tool without keywords",()=>{
    const grants=chatContractIds.map(toolId=>({toolId,version:1,approvalRef:id}));
    const tool=semanticSkillOffer(grants);
    expect(tool.schema).toMatchObject({properties:{skill:{enum:chatContractIds}}});
    expect(selectChatReadInvocation(call(tool.toolId,{skill:"aion_skill_memory_recall",query:"Orlando"}),semanticChatCatalogVersion))
      .toMatchObject({toolId:"aion_skill_memory_recall",offeredId:tool.toolId,args:{query:"Orlando"},semantic:true});
    expect(selectChatReadInvocation(call(tool.toolId,{skill:"aion_skill_execution_proof",query:"invalid"}),semanticChatCatalogVersion)).toBeNull();
    expect(selectChatReadInvocation(call(tool.toolId,{skill:"gmail.send"}),semanticChatCatalogVersion)).toBeNull();
    expect(selectChatReadInvocation(call(tool.toolId,{skill:"aion_skill_memory_recall"}),5)).toBeNull();
  });
  it("deduplicates equal local arguments but permits different approved topics",()=>{
    expect(chatToolInvocationKey("aion_skill_memory_recall"," Miami ")).toBe(chatToolInvocationKey("aion_skill_memory_recall","miami"));
    expect(chatToolInvocationKey("aion_skill_memory_recall","Miami")).not.toBe(chatToolInvocationKey("aion_skill_memory_recall","Orlando"));
    expect(chatToolInvocationKey("aion_skill_budget_status","extra")).toBe("aion_skill_budget_status");
  });
  it("keeps old empty external offers compatible without allowing new args under old versions",()=>{
    const tool="aion_approved_external_read";
    expect(selectChatReadInvocation(call(tool,{}),4)).toMatchObject({toolId:tool});
    expect(selectChatReadInvocation(call(tool,{query:"Miami"}),4)).toBeNull();
    expect(selectChatReadInvocation(call(tool,{query:"Miami"}),6)).toMatchObject({args:{query:"Miami"}});
  });
  it("binds locality only in the current public local-search proposal and receipt",()=>{
    const tool="aion_approved_external_read",args={query:"insurance offices North Miami",researchMode:"LOCATE_PLACES",locality:"North Miami"};
    expect(selectChatReadInvocation(call(tool,args),semanticChatCatalogVersion)).toMatchObject({toolId:tool,args});
    expect(selectChatReadInvocation(call(tool,{...args,researchMode:"INSPECT_PAGE"}),semanticChatCatalogVersion)).toBeNull();
    expect(selectChatReadInvocation(call(tool,args),4)).toBeNull();
    const receipt=externalRequestReceipt(id,id,"a".repeat(64),args.query,"LOCATE_PLACES",args.locality);
    expect(JSON.parse(receipt.slice("AION_CHAT_TOOL_V1:".length))).toMatchObject({query:args.query,researchMode:"LOCATE_PLACES",locality:"North Miami"});
  });
  it("inventories actual adapters without registering aliases for unscoped dispatch",()=>{
    const catalog=toolManifest(),ids=catalog.map(x=>x.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(["web.search","web.readPage","gmail.list","calendar.list","docs.get","github.checks","gmail.send","mission.runner"]));
    expect(resolveRegisteredTool({toolId:"gmail.send",schemaVersion:"1",args:{}},"BRAIN_PROPOSAL")).toBeNull();
  });
  it("allows only authorized terms for public contextual searches",()=>{
    expect(assertContextualPublicSearchQuery("Miami restaurants tomorrow",["Miami restaurants today","And tomorrow?"])).toMatchObject({ok:true});
    expect(assertContextualPublicSearchQuery("Miami secret restaurant",["Miami restaurant","secret"])).toMatchObject({ok:false});
    expect(assertContextualPublicSearchQuery("Orlando tomorrow",["Miami restaurants","And tomorrow?"])).toMatchObject({ok:false});
  });
});
