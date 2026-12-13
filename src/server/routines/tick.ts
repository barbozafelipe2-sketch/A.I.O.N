import type {AuthPool} from "../auth/identity.js";
import {advanceHistoryMission} from "../missions/history.js";
import {sweepDue} from "./scheduler.js";
import {runVigia} from "./vigia.js";

// Called only after the scheduled function has resolved its server-side owner.
export async function runLocalTick(pool:AuthPool,ownerSub:string,flags:{routines:boolean;missions:boolean}){
  const counts=await sweepDue(pool,ownerSub);
  if(flags.routines)await runVigia(pool,ownerSub);
  if(flags.missions){
    for(let i=0;i<5;i++) if(!await advanceHistoryMission(pool,ownerSub)) break;
  }
  if(counts.failed)throw Error("ROUTINE_SWEEP_PARTIAL_"+counts.failed);
  return counts;
}
