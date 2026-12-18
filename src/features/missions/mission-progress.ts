export const missionGroups=["all","active","waiting","complete","interrupted"] as const;
export type MissionGroup=(typeof missionGroups)[number];
const groups:Record<Exclude<MissionGroup,"all">,readonly string[]>={
  active:["QUEUED","RUNNING","RETRY_SCHEDULED"],
  waiting:["WAITING_USER","WAITING_APPROVAL","WAITING_EXTERNAL","WAITING_BUDGET","RECONCILING","BLOCKED"],
  complete:["COMPLETED"],
  interrupted:["PAUSED","CANCELLED","PARTIAL","FAILED"],
};

export function missionInGroup(status:string,group:MissionGroup){
  return group==="all"||groups[group].includes(status);
}

export function missionPlanProgress(steps:readonly {status:string}[]){
  const current=steps.filter(s=>s.status!=="SUPERSEDED");
  return {total:current.length,recorded:current.filter(s=>s.status==="DONE"||s.status==="COMPLETED").length};
}
