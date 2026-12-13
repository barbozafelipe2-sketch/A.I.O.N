import {z} from "zod";

const instant=z.string().refine(value=>{
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))return false;
  const epoch=Date.parse(value);
  return Number.isFinite(epoch)&&new Date(epoch).toISOString()===value;
},"Expected a canonical UTC instant");
const timeWindow={schemaVersion:z.literal(1),timezone:z.literal("UTC"),startAt:instant,endAt:instant.optional()};
export const utcRoutineProjection=z.discriminatedUnion("kind",[
  z.object({...timeWindow,kind:z.literal("ONCE")}).strict(),
  z.object({...timeWindow,kind:z.literal("INTERVAL"),intervalMinutes:z.number().int().positive().max(Number.MAX_SAFE_INTEGER)}).strict(),
]);
const ms=(iso:string)=>BigInt(Date.parse(iso));
const maximum=ms("9999-12-31T23:59:59.999Z");

/** F04 calendar primitives, not a scheduler or authorization. Project the
 * first eligible UTC instant strictly after the supplied cursor, or the
 * inclusive start if the caller supplies null. No effects or stored state. */
export function nextUtcRoutineOccurrence(input:unknown,after:unknown){
  const spec=utcRoutineProjection.parse(input),start=ms(spec.startAt);
  const cursor=instant.nullable().parse(after);
  const end=spec.endAt===undefined?null:ms(spec.endAt);
  if(end!==null&&end<=start)throw Error("ROUTINE_WINDOW_INVALID");
  let next=start;
  if(cursor!==null){
    const boundary=ms(cursor);
    if(boundary>=start){
      if(spec.kind==="ONCE")return null;
      const interval=BigInt(spec.intervalMinutes)*60_000n;
      next=start+((boundary-start)/interval+1n)*interval;
    }
  }
  if(next>maximum||(end!==null&&next>=end))return null;
  const scheduledFor=new Date(Number(next)).toISOString();
  return {scheduledFor,timeIdentity:scheduledFor,timezone:"UTC" as const,
    intendedLocalTime:scheduledFor.slice(0,-1),offsetMinutes:0};
}

