import {z} from "zod";

// General F04 objective plans. plan-graph.ts stays the narrow local lab gate
// for the history fixture; this module is the general contract: any objective
// decomposed into steps with dependencies, deadlines and priorities, plus the
// replan rule that already-executed actions are carried, never repeated.
// Pure only: no dispatcher, database, clock or plan mutation authority.

const stepKey=z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const instant=z.string().refine(value=>{
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))return false;
  const epoch=Date.parse(value);
  return Number.isFinite(epoch)&&new Date(epoch).toISOString()===value;
},"Expected a canonical UTC instant");
const step=z.object({
  key:stepKey,
  kind:z.enum(["COGNITIVE","DETERMINISTIC","TOOL","VERIFY"]),
  dependsOn:z.array(stepKey),
  deadlineAt:instant.optional(),
  priority:z.number().int().min(1).max(5).optional(),
}).strict();
// Operational envelope for one stored/walked graph, not a step quota.
const graphEnvelope=z.unknown().refine(value=>{
  try{return Buffer.byteLength(JSON.stringify(value)??"","utf8")<=2_000_000;}catch{return false;}
},"PLAN_GRAPH_BYTES").pipe(z.object({
  schemaVersion:z.literal(1),
  steps:z.array(step).min(1),
}).strict());
const planSchema=graphEnvelope;
const checkpointSchema=z.unknown().refine(value=>{
  try{return Buffer.byteLength(JSON.stringify(value)??"","utf8")<=2_000_000;}catch{return false;}
},"PLAN_CHECKPOINT_BYTES").pipe(z.array(stepKey));

export type ObjectiveStep=z.infer<typeof step>;
export type ObjectivePlan=z.infer<typeof planSchema>;
type Issue="INVALID_PLAN"|"DUPLICATE_STEP"|"INVALID_DEPENDENCY"|"DEPENDENCY_CYCLE"
  |"INVALID_CHECKPOINT"|"COMPLETED_STEP_MISSING"|"COMPLETED_STEP_REDEFINED";
export type PlanValidation={kind:"VALID";plan:ObjectivePlan}|{kind:"INVALID";reason:Issue};
export type StepSelection={kind:"INVALID";reason:Issue}|{kind:"READY";nextKeys:string[]}|{kind:"COMPLETE"};

const invalid=(reason:Issue):{kind:"INVALID";reason:Issue}=>({kind:"INVALID",reason});

function graphIssue(steps:readonly ObjectiveStep[]):Issue|null{
  const byKey=new Map(steps.map(s=>[s.key,s]));
  if(byKey.size!==steps.length)return "DUPLICATE_STEP";
  const remaining=new Map<string,number>(),children=new Map<string,string[]>();
  for(const s of steps){
    const unique=new Set(s.dependsOn);
    if(unique.size!==s.dependsOn.length||unique.has(s.key))return "INVALID_DEPENDENCY";
    remaining.set(s.key,unique.size);
    for(const dep of unique){
      if(!byKey.has(dep))return "INVALID_DEPENDENCY";
      const list=children.get(dep)??[];list.push(s.key);children.set(dep,list);
    }
  }
  const queue=steps.filter(s=>!s.dependsOn.length).map(s=>s.key);
  for(let i=0;i<queue.length;i++){
    for(const child of children.get(queue[i]!)??[]){
      const n=remaining.get(child)!-1;remaining.set(child,n);if(n===0)queue.push(child);
    }
  }
  return queue.length===steps.length?null:"DEPENDENCY_CYCLE";
}

function checkpointIssue(steps:readonly ObjectiveStep[],completed:readonly string[]):Issue|null{
  const byKey=new Map(steps.map(s=>[s.key,s]));
  const done=new Set(completed);
  if(done.size!==completed.length)return "INVALID_CHECKPOINT";
  for(const key of completed){
    const s=byKey.get(key);
    if(!s||s.dependsOn.some(dep=>!done.has(dep)))return "INVALID_CHECKPOINT";
  }
  return null;
}

export function validateObjectivePlan(raw:unknown):PlanValidation{
  const parsed=planSchema.safeParse(raw);
  if(!parsed.success)return invalid("INVALID_PLAN");
  const issue=graphIssue(parsed.data.steps);
  return issue?invalid(issue):{kind:"VALID",plan:parsed.data};
}

/** Ready steps are ordered deterministically: higher priority first, then
 * earlier deadline (no deadline last), then declaration order. */
export function selectObjectiveSteps(raw:unknown,completed:unknown):StepSelection{
  const parsed=planSchema.safeParse(raw);
  if(!parsed.success)return invalid("INVALID_PLAN");
  const done=checkpointSchema.safeParse(completed);
  if(!done.success)return invalid("INVALID_CHECKPOINT");
  const steps=parsed.data.steps;
  const graph=graphIssue(steps);if(graph)return invalid(graph);
  const checkpoint=checkpointIssue(steps,done.data);if(checkpoint)return invalid(checkpoint);
  const doneSet=new Set(done.data);
  if(doneSet.size===steps.length)return {kind:"COMPLETE"};
  const ready=steps
    .map((s,index)=>({s,index}))
    .filter(({s})=>!doneSet.has(s.key)&&s.dependsOn.every(dep=>doneSet.has(dep)));
  ready.sort((a,b)=>
    (b.s.priority??3)-(a.s.priority??3) ||
    (a.s.deadlineAt===undefined?1:0)-(b.s.deadlineAt===undefined?1:0) ||
    (a.s.deadlineAt??"").localeCompare(b.s.deadlineAt??"") ||
    a.index-b.index);
  return {kind:"READY",nextKeys:ready.map(({s})=>s.key)};
}

export type ReplanResult=
  |{kind:"INVALID";reason:Issue}
  |{kind:"READY";plan:ObjectivePlan;carriedKeys:string[];supersededKeys:string[]};

/** Build the next plan version. Completed steps are carried verbatim from the
 * previous plan (redefining one is a hard error, so an executed action can
 * never be silently repeated under a changed definition); every other
 * previous step is superseded by the replacement list. Replacement steps may
 * depend on carried steps, never the reverse. */
export function buildReplan(previousRaw:unknown,completedRaw:unknown,replacementRaw:unknown):ReplanResult{
  const previous=planSchema.safeParse(previousRaw);
  if(!previous.success)return invalid("INVALID_PLAN");
  const prevIssue=graphIssue(previous.data.steps);if(prevIssue)return invalid(prevIssue);
  const done=checkpointSchema.safeParse(completedRaw);
  if(!done.success)return invalid("INVALID_CHECKPOINT");
  const checkpoint=checkpointIssue(previous.data.steps,done.data);if(checkpoint)return invalid(checkpoint);
  const replacement=planSchema.safeParse(replacementRaw);
  if(!replacement.success)return invalid("INVALID_PLAN");
  const doneSet=new Set(done.data);
  const prevByKey=new Map(previous.data.steps.map(s=>[s.key,s]));
  const carried:ObjectiveStep[]=[];
  for(const key of done.data){
    const original=prevByKey.get(key);
    if(!original)return invalid("COMPLETED_STEP_MISSING");
    carried.push(original);
  }
  const carriedKeys=new Set(carried.map(s=>s.key));
  if(new Set(replacement.data.steps.map(s=>s.key)).size!==replacement.data.steps.length)return invalid("DUPLICATE_STEP");
  for(const s of replacement.data.steps){
    if(carriedKeys.has(s.key)){
      const original=prevByKey.get(s.key)!;
      if(JSON.stringify({...s,deadlineAt:s.deadlineAt??null,priority:s.priority??null})!==
        JSON.stringify({...original,deadlineAt:original.deadlineAt??null,priority:original.priority??null}))
        return invalid("COMPLETED_STEP_REDEFINED");
      continue; // identical restatement of a carried step is a no-op
    }
  }
  const pending=replacement.data.steps.filter(s=>!carriedKeys.has(s.key));
  const merged=[...carried,...pending];
  const mergedCheck=validateObjectivePlan({schemaVersion:1,steps:merged});if(mergedCheck.kind!=="VALID")return mergedCheck;
  // A carried step may only depend on carried steps (guaranteed by the closed
  // checkpoint), and pending steps keep the merged graph acyclic (checked).
  const supersededKeys=previous.data.steps.filter(s=>!doneSet.has(s.key)).map(s=>s.key);
  return {kind:"READY",plan:{schemaVersion:1,steps:merged},carriedKeys:done.data.slice(),supersededKeys};
}
