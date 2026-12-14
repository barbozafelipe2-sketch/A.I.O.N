import { z } from "zod";
import { routine } from "./editor.js";

const uuid=z.string().uuid();
const threshold=z.number().int().min(1).max(100_000);
export const conditionRoutine=routine.extend({
  spec:routine.shape.spec.omit({latePolicy:true,maxLatenessSeconds:true,maxCatchUp:true}).extend({
    schedule:z.object({
      kind:z.literal("CONDITION"),
      condition:z.object({source:z.literal("VERIFIED_SCHEDULED_COMPLETION_COUNT"),
        routineId:uuid,operator:z.literal("GTE"),threshold}).strict(),
    }),
  }),
});
export type ConditionRoutine=z.infer<typeof conditionRoutine>;
const choice=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("CONDITION"),record:conditionRoutine}),
  z.object({kind:z.literal("CALENDAR"),record:routine}),
]);
const list=z.object({
  items:z.array(z.unknown()).max(100),
  workerEnabled:z.boolean(),
  conditionAuthoringAvailable:z.literal(true).optional(),
  conditionActivationAvailable:z.literal(true).optional(),
  coalescingAuthoringAvailable:z.literal(true).optional(),
  coalescingActivationAvailable:z.literal(true).optional(),
});
export function readRoutineDesk(input:unknown){
  const parsed=list.parse(input);
  if(parsed.conditionActivationAvailable===true&&parsed.conditionAuthoringAvailable!==true)
    throw Error("CONDITION_AUTHORING_UNAVAILABLE");
  if(parsed.coalescingActivationAvailable===true&&parsed.coalescingAuthoringAvailable!==true)
    throw Error("COALESCING_AUTHORING_UNAVAILABLE");
  const items: Array<z.infer<typeof routine>>=[];
  const conditions:ConditionRoutine[]=[];
  for(const record of parsed.items){
    const schedule=z.object({spec:z.object({schedule:z.object({kind:z.string()})})}).parse(record).spec.schedule;
    const r=choice.parse({kind:schedule.kind==="CONDITION"?"CONDITION":"CALENDAR",record});
    if(r.kind==="CONDITION"){
      if(parsed.conditionAuthoringAvailable!==true)throw Error("CONDITION_AUTHORING_UNAVAILABLE");
      conditions.push(r.record);
    }else{
      if(r.record.spec.latePolicy==="COALESCE"&&parsed.coalescingAuthoringAvailable!==true)
        throw Error("COALESCING_AUTHORING_UNAVAILABLE");
      items.push(r.record);
    }
  }
  return {...parsed,items,conditions};
}

export function buildConditionDraft(form:FormData,requestId:string,availableSourceIds:readonly string[],existing?:ConditionRoutine){
  const source=String(form.get("sourceRoutineId")??"");
  const limit=String(form.get("threshold")??"");
  const name=String(form.get("name")??"").trim();
  if(!name||name.length>120||!uuid.safeParse(source).success||!availableSourceIds.includes(source)
    ||source===existing?.id||!/^\d{1,6}$/.test(limit)||!threshold.safeParse(Number(limit)).success||!form.has("confirm")){
    throw Error("Confira o nome, a rotina de origem, o número de conclusões e a confirmação.");
  }
  return {clientRequestId:requestId,name,confirmScope:true,
    ...(existing?{expectedVersion:existing.version}:{}),
    spec:{kind:"CONDITION",sourceRoutineId:source,threshold:Number(limit)}};
}
