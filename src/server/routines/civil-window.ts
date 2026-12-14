import {z} from "zod";
import {nextCivilDate} from "./civil-calendar.js";
import {projectLocalWallTime, type LocalWallTimeProjection} from "./local-wall-time.js";

const instant=z.string().refine(s=>Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s);
const base={
  schemaVersion:z.literal(1),timezone:z.string(),localTime:z.string(),
  startAt:instant,endAt:instant.optional(),
  dstGapPolicy:z.enum(["FIRST_VALID_SAME_DAY","SKIP"]),dstFoldPolicy:z.literal("EARLIEST"),
};
export const civil=z.discriminatedUnion("kind",[
  z.object({...base,kind:z.literal("DAILY")}).strict(),
  z.object({...base,kind:z.literal("WEEKLY"),weekdays:z.array(z.number()).min(1).max(7)}).strict(),
  z.object({...base,kind:z.literal("MONTHLY"),dayOfMonth:z.number(),monthDayPolicy:z.enum(["LAST_DAY","SKIP"])}).strict(),
]);

// Reconstruct the nominal day from the persisted instant. Never add 24h
// to a UTC cursor. Bound the expensive IANA projections while holding locks.
export function civilWindow(input:unknown,due:Date,now:string,maxLatenessSeconds?:number){
  const spec=civil.parse(input);
  let cursor=previousDay(spec.timezone,due);
  const window:LocalWallTimeProjection[]=[];
  if(maxLatenessSeconds!==undefined&&(!Number.isSafeInteger(maxLatenessSeconds)||maxLatenessSeconds<0))
    throw Error("CIVIL_INVALID_LATENESS");
  const nowMs=BigInt(Date.parse(instant.parse(now)));
  const expired=(slot:LocalWallTimeProjection)=>maxLatenessSeconds!==undefined
    && (nowMs-BigInt(Date.parse(slot.scheduledFor)))>BigInt(maxLatenessSeconds)*1000n;
  const pageSize=12;
  // One bounded look-ahead finds the actual next local slot across skipped
  // DST times. Only the strictly expired prefix can be safely paged: slicing
  // eligible slots would renew the per-window catch-up quota on each tick.
  for(let i=0;i<(maxLatenessSeconds===undefined?pageSize:28);i++){
    const date=nextCivilDate(spec,cursor);
    if(!date) throw Error("CIVIL_RANGE_EXHAUSTED");
    cursor=date;
    const slot=projectLocalWallTime({...spec,intendedLocalTime:date+"T"+spec.localTime});
    if(!slot) continue;
    if(!window.length && (slot.scheduledFor!==due.toISOString() || slot.scheduledFor<spec.startAt ||
      (spec.endAt && slot.scheduledFor>=spec.endAt))) throw Error("OFF_SCHEDULE_CURSOR");
    if(spec.endAt && slot.scheduledFor>=spec.endAt) return {window,slot:null};
    if(slot.scheduledFor>now) return {window,slot};
    if(window.length===pageSize){
      const firstEligible=window.findIndex(candidate=>!expired(candidate));
      if(firstEligible===0)throw Error("CIVIL_RECOVERY_WINDOW_TOO_LARGE");
      if(firstEligible>0)return {window:window.slice(0,firstEligible),slot:window[firstEligible]!};
      return {window,slot};
    }
    window.push(slot);
  }
  throw Error("CIVIL_RECOVERY_WINDOW_TOO_LARGE");
}

function previousDay(timeZone:string,due:Date){
  const parts=new Intl.DateTimeFormat("en-GB",{timeZone,calendar:"iso8601",
    year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(due);
  const {year,month,day}=Object.fromEntries(parts.map(p=>[p.type,p.value]));
  return new Date(Date.parse(year+"-"+month+"-"+day+"T00:00:00Z")-86400000).toISOString().slice(0,10);
}

export function firstCivil(input:unknown,now:Date){
  const spec=civil.parse(input);
  const start=new Date(Math.max(now.getTime(),Date.parse(spec.startAt)));
  let cursor=previousDay(spec.timezone,start);
  for(let i=0;i<12;i++){
    const date=nextCivilDate(spec,cursor);
    if(!date) return null;
    cursor=date;
    const slot=projectLocalWallTime({...spec,intendedLocalTime:date+"T"+spec.localTime});
    if(!slot || slot.scheduledFor<start.toISOString()) continue;
    return spec.endAt && slot.scheduledFor>=spec.endAt ? null : slot;
  }
  return null;
}
