import {z} from "zod";

const stepKey=z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const plan=z.object({
  schemaVersion:z.literal(1),
  steps:z.array(z.object({
    key:stepKey,
    kind:z.enum(["DETERMINISTIC","VERIFY"]),
    dependsOn:z.array(stepKey).max(128),
  }).strict()).min(1).max(512),
}).strict();

type Issue="INVALID_PLAN"|"DUPLICATE_STEP"|"INVALID_DEPENDENCY"|"DEPENDENCY_CYCLE"|"INVALID_CHECKPOINT";
type Result={kind:"INVALID";reason:Issue}|{kind:"READY";nextKeys:string[]}|{kind:"COMPLETE"};
const invalid=(reason:Issue):Result=>({kind:"INVALID",reason});

/** Pure F04 lab gate. Only local reversible step types; no dispatcher or plan mutation.
 * Topological sorting validates the whole graph even when a ready root exists. */
export function selectLocalMissionSteps(raw:unknown,checkpoint:unknown):Result{
  const parsed=plan.safeParse(raw),completed=z.array(stepKey).max(512).safeParse(checkpoint);
  if(!parsed.success)return invalid("INVALID_PLAN");
  if(!completed.success)return invalid("INVALID_CHECKPOINT");
  const steps=parsed.data.steps,byKey=new Map(steps.map(s=>[s.key,s]));
  if(byKey.size!==steps.length)return invalid("DUPLICATE_STEP");
  const remaining=new Map<string,number>(),children=new Map<string,string[]>();
  for(const step of steps){
    const unique=new Set(step.dependsOn);
    if(unique.size!==step.dependsOn.length||unique.has(step.key))return invalid("INVALID_DEPENDENCY");
    remaining.set(step.key,unique.size);
    for(const dependency of unique){
      if(!byKey.has(dependency))return invalid("INVALID_DEPENDENCY");
      const list=children.get(dependency)??[];list.push(step.key);children.set(dependency,list);
    }
  }
  const queue=steps.filter(step=>!step.dependsOn.length).map(step=>step.key);
  for(let i=0;i<queue.length;i++){
    for(const child of children.get(queue[i]!)??[]){
      const n=remaining.get(child)!-1;remaining.set(child,n);if(n===0)queue.push(child);
    }
  }
  if(queue.length!==steps.length)return invalid("DEPENDENCY_CYCLE");
  const done=new Set(completed.data);
  if(done.size!==completed.data.length||completed.data.some(key=>{
    const step=byKey.get(key);
    return !step||step.dependsOn.some(dep=>!done.has(dep));
  }))return invalid("INVALID_CHECKPOINT");
  if(done.size===steps.length)return {kind:"COMPLETE"};
  return {kind:"READY",nextKeys:steps
    .filter(step=>!done.has(step.key)&&step.dependsOn.every(dep=>done.has(dep))).map(step=>step.key)};
}
