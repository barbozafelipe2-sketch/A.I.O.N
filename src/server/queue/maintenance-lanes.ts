export type MaintenanceLane={
  id:"ROUTINES"|"BRIEFING"|"CHAT_EXPORT"|"OBJECTIVES"|"CHAT_RECOVERY"|"CORE_DISPATCH"|"ARTIFACT_PRODUCTION"|"ORPHAN_CLEANUP"|"WEB_PUSH"|"OPS_ALERTS"|"BACKUP_SNAPSHOT";
  run:()=>Promise<void>;
};
const sweepIntervalMs=15*60_000;

/** Give each enabled lane the first slot on a rotating basis, without changing
 * its task claims or sharing locks between lanes. Independent lanes still get a
 * turn when a previous lane reports a failure. */
export async function runMaintenanceLanes(lanes:readonly MaintenanceLane[],startedAt:number){
  if(lanes.length===0)return;
  const offset=Math.floor(startedAt/sweepIntervalMs)%lanes.length;
  const failed:MaintenanceLane["id"][]=[];
  for(let i=0;i<lanes.length;i++){
    const lane=lanes[(i+offset)%lanes.length]!;
    try{await lane.run();}
    catch{failed.push(lane.id);}
  }
  if(failed.length>0)throw Error("AION_MAINTENANCE_PARTIAL:"+failed.join(","));
}
