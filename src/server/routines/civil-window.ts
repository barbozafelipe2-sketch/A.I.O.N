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

function civilDateOf(timeZone:string,ms:number){
  const parts=new Intl.DateTimeFormat("en-GB",{timeZone,calendar:"iso8601",
    year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date(ms));
  const {year,month,day}=Object.fromEntries(parts.map(p=>[p.type,p.value]));
  return year+"-"+month+"-"+day;
}
function addDays(date:string,n:number){
  return new Date(Date.parse(date+"T00:00:00Z")+n*86400000).toISOString().slice(0,10);
}
function offsetSample(timeZone:string,date:string){
  // One Intl call per sampled day (never the full wall-time scan): enough to
  // notice an offset transition between consecutive slot dates.
  const probe=new Date(Date.parse(date+"T12:00:00.000Z"));
  const parts=new Intl.DateTimeFormat("en-GB",{timeZone,calendar:"iso8601",numberingSystem:"latn",hourCycle:"h23",
    year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit"}).formatToParts(probe);
  const v=Object.fromEntries(parts.map(p=>[p.type,p.value]));
  const asUtc=Date.parse(`${v.year}-${v.month}-${v.day}T${v.hour}:${v.minute}:${v.second}.000Z`);
  return Math.round((asUtc-probe.getTime())/60000);
}

export type CivilExpiredPrefix={firstScheduledFor:string;lastScheduledFor:string;count:number;nextScheduledFor:string|null};

/** Summarize a *provably expired* civil prefix (DAILY/WEEKLY/MONTHLY) without
 * projecting every slot: dates are stepped with pure calendar arithmetic,
 * offset transitions are detected with one Intl sample per slot date, and the
 * expensive wall-time oracle runs only for the due slot, transition dates and
 * the boundary neighborhood. Mirrors projectExpiredUtcPrefix's contract: the
 * caller persists the span and advances its cursor in the same transaction;
 * nothing here identifies an expired slot as eligible to run. Oversized or
 * unprovable spans fail closed, exactly like civilWindow. */
export function projectExpiredCivilPrefix(input:unknown,dueIso:string,nowIso:string,maxLatenessSeconds:number):CivilExpiredPrefix|null{
  const spec=civil.parse(input);
  const dueMs=Date.parse(instant.parse(dueIso)),nowMs=Date.parse(instant.parse(nowIso));
  if(!Number.isSafeInteger(maxLatenessSeconds)||maxLatenessSeconds<0||nowMs<dueMs)
    throw Error("ROUTINE_WINDOW_INVALID");
  const boundaryMs=nowMs-maxLatenessSeconds*1000; // slot is expired iff slotMs < boundaryMs
  if(dueMs>=boundaryMs)return null;
  const endMs=spec.endAt===undefined?null:Date.parse(spec.endAt);
  const effectiveBoundary=endMs!==null&&endMs<boundaryMs?endMs:boundaryMs;
  const windowStart=addDays(civilDateOf(spec.timezone,effectiveBoundary),-3);
  const project=(date:string)=>projectLocalWallTime({...spec,intendedLocalTime:date+"T"+spec.localTime});
  // The due cursor must be a real slot of this spec.
  const cursor=previousDay(spec.timezone,new Date(dueMs));
  const dueDate=nextCivilDate(spec,cursor);
  if(!dueDate)throw Error("CIVIL_RANGE_EXHAUSTED");
  const dueSlot=project(dueDate);
  if(!dueSlot||dueSlot.scheduledFor!==dueIso||dueSlot.scheduledFor<spec.startAt||
    (endMs!==null&&dueMs>=endMs))throw Error("OFF_SCHEDULE_CURSOR");
  let date=dueDate,slotsSeen=0,previousOffset=offsetSample(spec.timezone,date);
  const nullDates=new Set<string>();
  let lastExpired:{scheduledFor:string;date:string}|null=null;
  let firstEligible:LocalWallTimeProjection|null=null;
  let extraSteps=0;
  for(;;){
    slotsSeen++;
    if(slotsSeen>20000)throw Error("CIVIL_RECOVERY_WINDOW_TOO_LARGE");
    const offset=offsetSample(spec.timezone,date);
    const nearBoundary=date>=windowStart;
    const transition=date!==dueDate&&offset!==previousOffset;
    previousOffset=offset;
    if(nearBoundary||transition){
      const slot=project(date);
      if(!slot){
        nullDates.add(date);
      } else if(endMs===null||Date.parse(slot.scheduledFor)<endMs){
        const ms=Date.parse(slot.scheduledFor);
        if(ms<boundaryMs){lastExpired={scheduledFor:slot.scheduledFor,date};}
        else if(!firstEligible){firstEligible=slot;break;}
      } else break; // first slot at/after endAt: no further slots exist
    }
    if(firstEligible)break;
    if(date>addDays(civilDateOf(spec.timezone,effectiveBoundary),3)){
      // Boundary passed without an eligible slot in the neighborhood: keep
      // stepping (MONTHLY SKIP can jump weeks) but stay bounded.
      if(++extraSteps>64)throw Error("CIVIL_RECOVERY_WINDOW_TOO_LARGE");
    }
    const next=nextCivilDate(spec,date);
    if(!next)break;
    date=next;
  }
  if(!lastExpired)return null;
  // Expired slots are exactly the slot dates in [dueDate, lastExpired.date]
  // minus the dates that project to nothing (DST SKIP gaps). Dates were
  // enumerated in order; recount the closed range arithmetically per kind.
  let total=0,nulls=0;
  for(let d=dueDate;;){
    total++;
    if(nullDates.has(d))nulls++;
    if(d===lastExpired.date)break;
    const next=nextCivilDate(spec,d);
    if(!next||total>20000)throw Error("CIVIL_RECOVERY_WINDOW_TOO_LARGE");
    d=next;
  }
  const count=total-nulls;
  if(count<1)return null;
  return {firstScheduledFor:dueIso,lastScheduledFor:lastExpired.scheduledFor,count,
    nextScheduledFor:firstEligible?firstEligible.scheduledFor:null};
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
