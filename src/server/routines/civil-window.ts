import {z} from "zod";
import {nextCivilDate} from "./civil-calendar.js";
import {projectLocalWallTime, type LocalWallTimeProjection} from "./local-wall-time.js";

const instant=z.string().refine(s=>Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s);
const base={
  schemaVersion:z.literal(1),timezone:z.string(),localTime:z.string(),
  startAt:instant,endAt:instant.optional(),
  dstGapPolicy:z.enum(["FIRST_VALID_SAME_DAY","SKIP"]),dstFoldPolicy:z.literal("EARLIEST"),
};
const civil=z.discriminatedUnion("kind",[
  z.object({...base,kind:z.literal("DAILY")}).strict(),
  z.object({...base,kind:z.literal("WEEKLY"),weekdays:z.array(z.number()).min(1).max(7)}).strict(),
  z.object({...base,kind:z.literal("MONTHLY"),dayOfMonth:z.number(),monthDayPolicy:z.enum(["LAST_DAY","SKIP"])}).strict(),
]);

// Reconstruct the nominal day from the persisted instant. Never add 24h
// to a UTC cursor. Bound the expensive IANA projections while holding locks.
export function civilWindow(input:unknown,due:Date,now:string){
  const spec=civil.parse(input);
  const parts=new Intl.DateTimeFormat("en-GB",{timeZone:spec.timezone,calendar:"iso8601",
    year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(due);
  const {year,month,day}=Object.fromEntries(parts.map(p=>[p.type,p.value]));
  let cursor=new Date(Date.parse(year+"-"+month+"-"+day+"T00:00:00Z")-86400000).toISOString().slice(0,10);
  const window:LocalWallTimeProjection[]=[];
  for(let i=0;i<12;i++){
    const date=nextCivilDate(spec,cursor);
    if(!date) throw Error("CIVIL_RANGE_EXHAUSTED");
    cursor=date;
    const slot=projectLocalWallTime({...spec,intendedLocalTime:date+"T"+spec.localTime});
    if(!slot) continue;
    if(!window.length && (slot.scheduledFor!==due.toISOString() || slot.scheduledFor<spec.startAt ||
      (spec.endAt && slot.scheduledFor>=spec.endAt))) throw Error("OFF_SCHEDULE_CURSOR");
    if(spec.endAt && slot.scheduledFor>=spec.endAt) return {window,slot:null};
    if(slot.scheduledFor>now) return {window,slot};
    window.push(slot);
  }
  throw Error("CIVIL_RECOVERY_WINDOW_TOO_LARGE");
}
