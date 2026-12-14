import type {AuthPool} from "../auth/identity.js";
import {advanceHistoryMission} from "../missions/history.js";
import {sweepDue,sweepLocalConditions} from "./scheduler.js";
import {claimCoalescedHistory,finishCoalescedHistory,runVigia} from "./vigia.js";

// Only internal callers may opt into local conditions; no hosted caller sets this flag.
export async function runLocalTick(pool:AuthPool,ownerSub:string,flags:{routines:boolean;missions:boolean;localConditions?:true;localCoalescing?:true}){
  const counts=await sweepDue(pool,ownerSub,flags.localCoalescing===true?{allowCoalescing:true}:{});
  if(flags.localCoalescing===true){
    for(let i=0;i<4;i++){
      const claim=await claimCoalescedHistory(pool,ownerSub);
      if(!claim)break;
      if(claim.next==="RUNNING")await finishCoalescedHistory(pool,ownerSub,claim);
    }
  }
  if(flags.routines)await runVigia(pool,ownerSub);
  if(flags.missions){
    for(let i=0;i<5;i++) if(!await advanceHistoryMission(pool,ownerSub)) break;
  }
  const conditions=flags.localConditions===true?await sweepLocalConditions(pool,ownerSub):null;
  if(conditions?.failed)throw Error("ROUTINE_CONDITION_SWEEP_PARTIAL_"+conditions.failed);
  if(counts.failed)throw Error("ROUTINE_SWEEP_PARTIAL_"+counts.failed);
  return conditions?{...counts,conditions}:counts;
}
