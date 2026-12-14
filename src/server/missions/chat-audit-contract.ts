import type {ObjectivePlan} from "./objective-plan.js";

export const chatAuditCriteria=["CHAT_STATUS_CAPTURED","CHAT_STATUS_RECEIPT_VERIFIED"] as const;
export const chatAuditPlan:ObjectivePlan={schemaVersion:1,steps:[
 {key:"collect",kind:"DETERMINISTIC",dependsOn:[]},
 {key:"verify",kind:"VERIFY",dependsOn:["collect"]}
]};
export const chatAuditScope={objectiveExecutor:"INTERNAL_CHAT_AUDIT_V1",effect:"NONE"} as const;
export function isChatAuditPlan(p:ObjectivePlan,criteria:readonly string[],expected:readonly string[]=chatAuditCriteria){
 return p.steps.length===2&&p.steps.every((s,i)=>{
   const fixed=chatAuditPlan.steps[i]!;
   return s.key===fixed.key&&s.kind===fixed.kind&&s.priority===undefined&&s.deadlineAt===undefined&&
     s.dependsOn.length===fixed.dependsOn.length&&s.dependsOn.every((d,j)=>d===fixed.dependsOn[j]);
 })&&criteria.length===expected.length&&criteria.every((x,i)=>x===expected[i]);
}

const missionAuditScope={objectiveExecutor:"INTERNAL_MISSION_AUDIT_V1",effect:"NONE"} as const;
export const internalObjectiveNames=["CHAT_STATUS_AUDIT","MISSION_STATUS_AUDIT"] as const;
export const internalObjectiveDefinitions={
  CHAT_STATUS_AUDIT:{
    scope:chatAuditScope,criteria:chatAuditCriteria,toolId:"aion_chat_status_snapshot",
    title:"Auditoria de estados do chat",description:"Conferir os estados recentes no chat principal",
    resultPrefix:"Auditoria do chat",receiptPrefix:"CHAT_AUDIT_RESULT:"
  },
  MISSION_STATUS_AUDIT:{
    scope:missionAuditScope,criteria:["MISSION_STATUS_CAPTURED","MISSION_STATUS_RECEIPT_VERIFIED"],
    toolId:"aion_mission_status_snapshot",title:"Auditoria de estados de missões",
    description:"Conferir os estados das missões vinculadas ao chat principal",
    resultPrefix:"Auditoria de missões",receiptPrefix:"MISSION_AUDIT_RESULT:"
  }
} as const;
export type InternalObjectiveExecutor=typeof internalObjectiveDefinitions[keyof typeof internalObjectiveDefinitions]["scope"]["objectiveExecutor"];
export const internalObjectiveScopes=internalObjectiveNames.map(name=>internalObjectiveDefinitions[name].scope);
export function findInternalObjective(kind:unknown){
  return internalObjectiveNames.map(name=>internalObjectiveDefinitions[name]).find(x=>x.scope.objectiveExecutor===kind);
}
