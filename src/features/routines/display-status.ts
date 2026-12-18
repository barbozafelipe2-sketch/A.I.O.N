import {supported,type Routine} from "./editor.js";

export const routineLabels={
  REVOKED:"Revogada", EXPIRED:"Aprovação vencida", ENDED:"Encerrada",
  ACTIVE:"Agendamento ativo", APPROVED_PAUSED:"Aprovada e pausada",
  REVIEW:"Aguardando aprovação", UNAVAILABLE:"Estado indisponível",
} as const;
export type RoutineFilter="all"|"active"|"review";
export function routineDisplayStatus(r:Routine):keyof typeof routineLabels{
  if(r.approvalStatus==="REVOKED")return "REVOKED";
  if(r.expired)return "EXPIRED";
  if(!r.nextDueAt)return "ENDED";
  if(r.approvalStatus==="APPROVED")return r.enabled?"ACTIVE":"APPROVED_PAUSED";
  if(!r.approvalStatus&&supported(r)&&!r.enabled)return "REVIEW";
  return "UNAVAILABLE";
}
export function matchesRoutine(r:Routine,filter:RoutineFilter){
  if(filter==="all")return true;
  return routineDisplayStatus(r)===(filter==="review"?"REVIEW":"ACTIVE");
}
