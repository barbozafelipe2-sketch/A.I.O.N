export const cognitiveActions=["pause","resume","cancel"] as const;
export const cognitiveCancelStates=["QUEUED","WAITING_INPUT","WAITING_APPROVAL","WAITING_BUDGET","PAUSED","RUNNING","RECONCILING","WAITING_EXTERNAL","BLOCKED","PARTIAL"] as const;
type Action=typeof cognitiveActions[number];
export function canControlCognitiveMission(action:Action,status:string,reason:string|null){
  if(action==="cancel")return cognitiveCancelStates.some(candidate=>candidate===status);
  if(action==="pause"&&["RUNNING","RECONCILING","WAITING_EXTERNAL"].includes(status))return reason!=="OWNER_PAUSE_REQUESTED";
  return cognitiveMissionHoldTransition(action,status,reason)!==null;
}
export function cognitiveMissionHoldTransition(action:"pause"|"resume",status:string,reason:string|null){
  if(action==="pause"){
    const type=status==="QUEUED"?"QUEUED":status==="WAITING_APPROVAL"?"APPROVAL":
      status==="WAITING_BUDGET"?(reason==="MISSION_CHILD_INSUFFICIENT_BUDGET"?"CHILD_BUDGET":"BUDGET"):null;
    return type?{status:"PAUSED",reason:"OWNER_PAUSED_"+type}:null;
  }
  if(status!=="PAUSED")return null;
  switch(reason){
    case "OWNER_PAUSED_QUEUED":return {status:"QUEUED",reason:"OWNER_RESUMED"};
    case "OWNER_PAUSED_APPROVAL":return {status:"WAITING_APPROVAL",reason:"MISSION_TOOL_APPROVAL_REQUIRED"};
    case "OWNER_PAUSED_BUDGET":return {status:"WAITING_BUDGET",reason:"INSUFFICIENT_BUDGET"};
    case "OWNER_PAUSED_CHILD_BUDGET":return {status:"WAITING_BUDGET",reason:"MISSION_CHILD_INSUFFICIENT_BUDGET"};
    default:return null;
  }
}
