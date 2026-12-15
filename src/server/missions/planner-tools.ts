import {z} from "zod";
import {resolveRegisteredTool,toolSchemaVersion} from "../queue/tool-registry.js";
import {artifactDraft,effectKind,needsApproval,type MissionTool} from "./mission-tool-contract.js";
import type {ObjectiveStep} from "./objective-plan.js";

const key=z.string().regex(/^work_[a-z0-9_]{1,40}$/);
const localPriority=z.number().int().min(1).max(5).optional();
const ordinary=z.object({key,instruction:z.string().trim().min(1).max(2000),dependsOn:z.array(key),priority:localPriority}).strict();
const chosen=z.object({key,toolId:z.string(),schemaVersion:z.string(),dependsOn:z.array(key),priority:localPriority,draftParts:z.literal(true).optional()}).strict();
const workPage=z.object({steps:z.array(z.union([ordinary,chosen])).min(1),hasMore:z.boolean().default(false)}).strict();
// Read-only catalog navigation is a separate result, never interpreted as
// a work/effect request. The server mounts the requested page from its DAG.
export const plannerOutput=z.union([workPage,z.object({inspectPage:z.number().int().positive().safe()}).strict()]);
export type PlanningStep=ObjectiveStep&{instruction:string;tool?:MissionTool};

function slots(tools:readonly MissionTool[]){
  return new Map(tools.flatMap((spec,index)=>{
    const toolId=effectKind(spec);
    const registered=resolveRegisteredTool({toolId,schemaVersion:toolSchemaVersion,args:spec},"MISSION_STEP");
    return registered?[["work_tool_"+index,{toolId,schemaVersion:toolSchemaVersion,spec,risk:registered.risk}] as const]:[];
  }));
}

/** Model sees only handles and bounded capability descriptors, not underlying
 * write content/IDs. Arguments never originate in model output. */
export function planningCatalog(tools:readonly MissionTool[]){
  return [...slots(tools)].map(([key,{toolId,schemaVersion,spec,risk}])=>({key,toolId,schemaVersion,risk,requiresOwnerApproval:needsApproval(spec),proposalOnly:true,
    ...(spec.kind==="artifact"?{format:spec.format}:spec.kind==="workspace_write"?{action:spec.input.action}:spec.kind==="image"?{capability:spec.original?"edit private image":"generate private image"}:{})}));
}

export function resolvePlanningPage(steps:z.infer<typeof workPage>["steps"],tools:readonly MissionTool[],page:string,dynamic:boolean){
  const registered=slots(tools),out:PlanningStep[]=[];
  for(const step of steps){
    const deps=[page,...step.dependsOn];
    if("instruction" in step){
      if(dynamic&&/^work_tool_/.test(step.key))return null;
      out.push({key:step.key,kind:"COGNITIVE",dependsOn:deps,priority:step.priority,instruction:step.instruction});
      continue;
    }
    const entry=registered.get(step.key);
    if(!dynamic||!entry||step.toolId!==entry.toolId||step.schemaVersion!==entry.schemaVersion)return null;
    const spec=entry.spec;
    if(step.draftParts&&(
      spec.kind!=="artifact"||(spec.format!=="docx"&&spec.format!=="pdf")||
      step.dependsOn.length<2||step.dependsOn.length>8||new Set(step.dependsOn).size!==step.dependsOn.length
    ))return null;
    if(spec.kind==="artifact"&&step.draftParts){
      const drafts=step.dependsOn.map((source,i)=>{
        const draft="draft_"+step.key+"_"+i;
        out.push({key:draft,kind:"COGNITIVE",dependsOn:[page,source],instruction:
          artifactDraft(spec)+" Only write section "+(i+1)+" of "+step.dependsOn.length+
          " using this section's source. Do not summarize other sections, add a document-wide introduction or conclusion, or repeat the document title."});
        return draft;
      });
      out.push({key:step.key,kind:"TOOL",priority:step.priority,dependsOn:drafts,instruction:"Render the authorized document sections in their declared order",tool:spec});
    }else if(spec.kind==="artifact"){
      const draft="draft_"+step.key;
      out.push({key:draft,kind:"COGNITIVE",dependsOn:deps,instruction:artifactDraft(spec)});
      out.push({key:step.key,kind:"TOOL",priority:step.priority,dependsOn:[draft],instruction:"Render authorized private artifact",tool:spec});
    }else if(spec.kind==="workspace_write"||spec.kind==="image"){
      out.push({key:step.key,kind:"TOOL",priority:step.priority,dependsOn:deps,instruction:"Await exact owner approval, then execute authorized "+spec.kind,tool:spec});
    }else if(spec.kind==="runner"){
      out.push({key:step.key,kind:"TOOL",priority:step.priority,dependsOn:deps,instruction:"Await exact owner approval, then dispatch the authorized Agent Runner job",tool:spec});
    }else return null;
  }
  return out;
}

// Stable order follows declaration order of the persisted graph. A catalog
// is complete across pages; exact keys and dependencies are never replaced
// by a rolling window or inferred from model prose.
export const PLAN_CATALOG_PAGE_SIZE=24;
export function planCatalogPage(work:readonly PlanningStep[],page:number){
  const pages=Math.max(1,Math.ceil(work.length/PLAN_CATALOG_PAGE_SIZE));
  if(!Number.isSafeInteger(page)||page<1||page>pages)return null;
  const start=(page-1)*PLAN_CATALOG_PAGE_SIZE;
  const items=work.slice(start,start+PLAN_CATALOG_PAGE_SIZE).map(x=>({
    key:x.key,kind:x.kind,instruction:x.instruction.slice(0,100),
    dependencyCount:x.dependsOn.length,
  }));
  return {page,pages,total:work.length,items};
}
/** Hierarchical synthesis: bound dependency fan-in and checkpoint every
 * subplan's result, while retaining the original work/effect nodes.
 * No new external operation is introduced. */
export function planSubplanSynthesis(keys:readonly string[],fanIn=16){
  if(!Number.isSafeInteger(fanIn)||fanIn<2||fanIn>32||new Set(keys).size!==keys.length)
    throw Error("MISSION_SUBPLAN_INVALID");
  const steps:PlanningStep[]=[];let frontier=[...keys],level=0;
  while(frontier.length>fanIn){
    const next:string[]=[];
    for(let i=0;i<frontier.length;i+=fanIn){
      const group=frontier.slice(i,i+fanIn);
      if(group.length===1){next.push(group[0]!);continue;}
      const key="subplan_merge_"+level+"_"+Math.floor(i/fanIn);
      steps.push({key,kind:"COGNITIVE",dependsOn:group,
        instruction:"Consolidate this subplan's dependency outputs in order. Preserve requirements, concrete findings, source and artifact IDs, exact confirmed receipt references, and unresolved gaps. Distinguish facts from proposals; do not repeat effects. Return a self-contained evidence digest for the next synthesis level."});
      next.push(key);
    }
    frontier=next;level++;
  }
  return {steps,roots:frontier};
}
