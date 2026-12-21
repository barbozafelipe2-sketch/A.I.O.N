import type {AuthPool} from "../auth/identity.js";
import {advanceHistoryMission} from "../missions/history.js";
import {sweepDue,sweepLocalConditions} from "./scheduler.js";
import {claimCoalescedHistory,finishCoalescedHistory,runVigia} from "./vigia.js";

// Only internal callers may opt into local conditions; no hosted caller sets this flag.
export async function runLocalTick(pool:AuthPool,ownerSub:string,flags:{routines:boolean;missions:boolean;admitScheduled?:boolean;localConditions?:true;localCoalescing?:true;canStart?:()=>boolean}){
  const canStart=flags.canStart??(()=>true);
  // A failed sublane must not starve independent due work. Never retry an
  // ambiguous claim inside this tick; durable recovery owns the next attempt.
  const failures:string[]=[];
  const attempt=async<T>(lane:string,run:()=>Promise<T>):Promise<T|undefined>=>{
    try{return await run();}catch{failures.push(lane);return undefined;}
  };
  const counts=flags.admitScheduled===false?{checked:0,queued:0,failed:0}:
    await attempt("ADMISSION",()=>sweepDue(pool,ownerSub,{...(flags.localCoalescing===true?{allowCoalescing:true as const}:{}),canStart}));
  if(flags.localCoalescing===true)await attempt("COALESCED",async()=>{
    for(let i=0;i<4&&canStart();i++){
      const claim=await claimCoalescedHistory(pool,ownerSub);
      if(!claim)break;
      if(claim.next==="RUNNING")await finishCoalescedHistory(pool,ownerSub,claim);
    }
  });
  if(flags.routines&&canStart())await attempt("VIGIA",()=>runVigia(pool,ownerSub,canStart));
  if(flags.missions)await attempt("HISTORY",async()=>{
    for(let i=0;i<5&&canStart();i++) if(!await advanceHistoryMission(pool,ownerSub)) break;
  });
  const conditions=flags.localConditions===true&&canStart()?await attempt("CONDITIONS",()=>sweepLocalConditions(pool,ownerSub,canStart)):null;
  if(failures.length)throw Error("ROUTINE_TICK_PARTIAL:"+failures.join(","));
  if(conditions?.failed)throw Error("ROUTINE_CONDITION_SWEEP_PARTIAL_"+conditions.failed);
  if(!counts)throw Error("ROUTINE_TICK_ADMISSION_MISSING");
  if(counts.failed)throw Error("ROUTINE_SWEEP_PARTIAL_"+counts.failed);
  return conditions?{...counts,conditions}:counts;
}
