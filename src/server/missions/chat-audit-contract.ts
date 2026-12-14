import type {ObjectivePlan} from "./objective-plan.js";

export const chatAuditCriteria=["CHAT_STATUS_CAPTURED","CHAT_STATUS_RECEIPT_VERIFIED"] as const;
export const chatAuditPlan:ObjectivePlan={schemaVersion:1,steps:[
 {key:"collect",kind:"DETERMINISTIC",dependsOn:[]},
 {key:"verify",kind:"VERIFY",dependsOn:["collect"]}
]};
export const chatAuditScope={objectiveExecutor:"INTERNAL_CHAT_AUDIT_V1",effect:"NONE"} as const;
export function isChatAuditPlan(p:ObjectivePlan,criteria:readonly string[]){
 return p.steps.length===2&&p.steps.every((s,i)=>{
   const fixed=chatAuditPlan.steps[i]!;
   return s.key===fixed.key&&s.kind===fixed.kind&&s.priority===undefined&&s.deadlineAt===undefined&&
     s.dependsOn.length===fixed.dependsOn.length&&s.dependsOn.every((d,j)=>d===fixed.dependsOn[j]);
 })&&criteria.length===chatAuditCriteria.length&&criteria.every((x,i)=>x===chatAuditCriteria[i]);
}
