import {parseBrainStepResult,type BrainAdapter} from "../models/brain-adapter.js";

export const objectives=["Audit routine history by status","Audit routine history by occurrence type"] as const;
export type Objective=typeof objectives[number];
export function criteriaFor(goal:Objective){
  return ["TOTAL",goal===objectives[0]?"BY_STATUS":"BY_TYPE"].map(criterionId=>({criterionId,required:true,
    verificationType:"DATABASE",description:criterionId,evidenceExpected:"Occurrence counts"}));
}

// Only a pre-authorized adapter with a zero upper cost bound may be used here.
// The planner has no account, routine, database, tool or dispatch authority.
export async function proposeOrder(brain:BrainAdapter,modelSlotVersion:string,operationId:string,goal:Objective){
  const criteria=criteriaFor(goal).map(c=>c.criterionId);
  const input={modelSlotVersion,operationId,tools:[],outputBudgetPerCall:256,timeoutMs:5000,
    inputMessages:[{role:"SYSTEM" as const,text:"Return one PROPOSE_PLAN with the exact objective and criteria. Order total and groups, then verify. No tools."},
      {role:"USER" as const,text:JSON.stringify({objective:goal,criteria})}]};
  const estimate=await brain.estimateMaxCost(input);
  if(estimate?.currency!=="USD" || estimate.maximumMicros!==0) throw Error("NO_ZERO_COST_PERMIT");
  const result=parseBrainStepResult(operationId,await brain.generateStep(input));
  const [p]=result.proposals;
  if(result.status!=="COMPLETE" || result.finishReason!=="STOP" || result.toolCalls.length ||
    result.proposals.length!==1 || p?.kind!=="PROPOSE_PLAN" || p.objective!==goal ||
    JSON.stringify(p.criteria)!==JSON.stringify(criteria) ||
    !['["total","groups","verify"]','["groups","total","verify"]'].includes(JSON.stringify(p.nextSteps)))
    throw Error("INVALID_MISSION_PROPOSAL");
  return p.nextSteps[0]==="groups"?"GROUPS_FIRST":"TOTAL_FIRST";
}
