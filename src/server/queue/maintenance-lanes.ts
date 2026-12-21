export type MaintenanceLane={
  id:"MEMORY_CONSOLIDATION"|"ROUTINES"|"BRIEFING"|"CHAT_EXPORT"|"OBJECTIVES"|"CHAT_RECOVERY"|"CORE_DISPATCH"|"ARTIFACT_PRODUCTION"|"ORPHAN_CLEANUP"|"WEB_PUSH"|"OPS_ALERTS"|"BACKUP_SNAPSHOT"|"BACKUP_PRIVATE";
  run:(admission:MaintenanceAdmission)=>Promise<void>;
};
export type MaintenanceAdmission={canStart:(minimumMs?:number)=>boolean};
const platformBudgetMs=23_000;
const laneBudgetMs=16_000;
const minimumLaneMs=12_000;
const sweepIntervalMs=15*60_000;

/** Give each enabled lane the first slot on a rotating basis, without changing
 * its task claims or sharing locks between lanes. Independent lanes still get a
 * turn when a previous lane reports a failure. */
export async function runMaintenanceLanes(lanes:readonly MaintenanceLane[],startedAt:number,
  clock:()=>number=()=>performance.now(),sweepStarted=clock(),onDeferred?:(id:MaintenanceLane["id"])=>void){
  const deferred:MaintenanceLane["id"][]=[];
  if(lanes.length===0)return deferred;
  const offset=Math.floor(startedAt/sweepIntervalMs)%lanes.length;
  const failed:MaintenanceLane["id"][]=[];
  for(let i=0;i<lanes.length;i++){
    const lane=lanes[(i+offset)%lanes.length]!;
    const laneStarted=clock();
    const deadline=Math.min(sweepStarted+platformBudgetMs,laneStarted+laneBudgetMs);
    const canStart=(minimumMs=8_000)=>clock()+minimumMs<=deadline;
    if(!canStart(minimumLaneMs)){
      deferred.push(lane.id);
      onDeferred?.(lane.id);
      continue;
    }
    // Admission is cooperative. Never abort an already-claimed or unsettled effect.
    try{await lane.run({canStart});}
    catch{failed.push(lane.id);}
  }
  if(failed.length>0)throw Error("AION_MAINTENANCE_PARTIAL:"+failed.join(","));
  return deferred;
}
