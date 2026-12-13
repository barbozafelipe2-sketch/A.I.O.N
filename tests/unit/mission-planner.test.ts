import {it,expect,vi} from "vitest";
import {objectives,proposeOrder} from "../../src/server/missions/planner.js";
import type {BrainAdapter} from "../../src/server/models/brain-adapter.js";

function mock(nextSteps:string[],maximumMicros=0){
  return {
    estimateMaxCost:async()=>({currency:"USD",maximumMicros}),
    generateStep:vi.fn(async()=>({operationId:"test",startedAt:new Date().toISOString(),status:"COMPLETE",finishReason:"STOP",
      proposals:[{kind:"PROPOSE_PLAN",objective:objectives[0],criteria:["TOTAL","BY_STATUS"],nextSteps}],
      toolCalls:[],contentSegments:[]})),
    getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
    cancel:async()=>"UNSUPPORTED",normalizeUsage:()=>undefined,
  } as BrainAdapter;
}
it("accepts only a bounded reordering and sends no tools",async()=>{
  const brain=mock(["groups","total","verify"]);
  expect(await proposeOrder(brain,"fixture","test",objectives[0])).toBe("GROUPS_FIRST");
  expect(brain.generateStep).toHaveBeenCalledWith(expect.objectContaining({tools:[]}));
});
it("rejects extra steps, changed objectives and mismatched operation IDs",async()=>{
  await expect(proposeOrder(mock(["publish","verify"]),"fixture","test",objectives[0])).rejects.toThrow();
  const brain=mock(["groups","total","verify"]);
  await expect(proposeOrder(brain,"fixture","test",objectives[1])).rejects.toThrow();
  await expect(proposeOrder(brain,"fixture","other",objectives[0])).rejects.toThrow();
});
it("refuses a paid call before dispatch",async()=>{
  const brain=mock([],1);
  await expect(proposeOrder(brain,"fixture","test",objectives[0])).rejects.toThrow("NO_ZERO_COST_PERMIT");
  expect(brain.generateStep).not.toHaveBeenCalled();
});
