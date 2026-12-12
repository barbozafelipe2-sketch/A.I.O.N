export const taskStates = ["QUEUED","RUNNING","WAITING_USER","WAITING_APPROVAL","WAITING_EXTERNAL","WAITING_BUDGET","RETRY_SCHEDULED","RECONCILING","PAUSED","BLOCKED","PARTIAL","COMPLETED","FAILED","CANCELLED"] as const;
export type TaskState = typeof taskStates[number];
const terminal = new Set<TaskState>(["COMPLETED","FAILED","CANCELLED"]);
const waiting: TaskState[] = ["WAITING_USER","WAITING_APPROVAL","WAITING_EXTERNAL","WAITING_BUDGET"];
const transitions: Record<TaskState,readonly TaskState[]> = {
  QUEUED:["RUNNING","WAITING_USER","WAITING_APPROVAL","WAITING_EXTERNAL","WAITING_BUDGET","BLOCKED","PAUSED","CANCELLED"],
  RUNNING:["QUEUED",...waiting,"RETRY_SCHEDULED","RECONCILING","PAUSED","BLOCKED","PARTIAL","FAILED","COMPLETED","CANCELLED"],
  WAITING_USER:["QUEUED","BLOCKED","PAUSED","CANCELLED"],
  WAITING_APPROVAL:["QUEUED","BLOCKED","PAUSED","CANCELLED"],
  WAITING_EXTERNAL:["QUEUED","RECONCILING","BLOCKED","PAUSED","CANCELLED"],
  WAITING_BUDGET:["QUEUED","BLOCKED","PAUSED","CANCELLED"],
  RETRY_SCHEDULED:["QUEUED","BLOCKED","FAILED","PAUSED","CANCELLED"],
  RECONCILING:["QUEUED","WAITING_EXTERNAL","RETRY_SCHEDULED","PAUSED","BLOCKED","PARTIAL","FAILED","COMPLETED","CANCELLED"],
  PAUSED:["QUEUED","RECONCILING","CANCELLED"],
  BLOCKED:["QUEUED","RECONCILING","CANCELLED"],
  PARTIAL:["QUEUED","RECONCILING","CANCELLED"],
  COMPLETED:[],FAILED:[],CANCELLED:[],
};
export type TransitionEvidence = {
  authorized:boolean; reason:string; effectUncertain?:boolean; dependenciesReady?:boolean;
  leaseValid?:boolean; reservationValid?:boolean; checkpointCommitted?:boolean;
  criteriaVerified?:boolean; definitiveFailure?:boolean; cancellationConfirmed?:boolean;
  retrySafe?:boolean; attempts?:number; conditionResolved?:boolean; retryDue?:boolean;
};
/** Model proposals never bypass these domain guards. Caller must derive
 * evidence from locked DB records, never from an untrusted request. */
export function canTransition(from:TaskState,to:TaskState,e:TransitionEvidence):boolean {
  if(terminal.has(from)||!transitions[from].includes(to)||!e.authorized||!e.reason.trim()) return false;
  if(e.effectUncertain && !["RECONCILING","WAITING_EXTERNAL","BLOCKED"].includes(to)) return false;
  if(to==="RUNNING") return Boolean(e.dependenciesReady&&e.leaseValid&&e.reservationValid);
  if(to==="COMPLETED") return Boolean(e.criteriaVerified&&e.checkpointCommitted);
  if(to==="FAILED") return Boolean(e.definitiveFailure);
  if(to==="CANCELLED") return Boolean(e.cancellationConfirmed);
  if(to==="RETRY_SCHEDULED") return Boolean(e.retrySafe&&Number.isInteger(e.attempts)&&e.attempts!>=1&&e.attempts!<4&&e.reservationValid);
  if(to==="QUEUED") {
    if(from==="RUNNING") return Boolean(e.checkpointCommitted);
    if(from==="RETRY_SCHEDULED") return Boolean(e.retryDue&&e.conditionResolved);
    return Boolean(e.conditionResolved);
  }
  return true;
}
