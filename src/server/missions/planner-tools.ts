import {z} from "zod";
import {resolveRegisteredTool,toolSchemaVersion} from "../queue/tool-registry.js";
import {artifactDraft,effectKind,type MissionTool} from "./mission-tool-contract.js";
import type {ObjectiveStep} from "./objective-plan.js";

const key=z.string().regex(/^work_[a-z0-9_]{1,40}$/);
const ordinary=z.object({key,instruction:z.string().trim().min(1).max(2000),dependsOn:z.array(key)}).strict();
const chosen=z.object({key,toolId:z.string(),schemaVersion:z.string(),dependsOn:z.array(key),draftParts:z.literal(true).optional()}).strict();
export const plannerOutput=z.object({steps:z.array(z.union([ordinary,chosen])).min(1),hasMore:z.boolean().default(false)}).strict();
export type PlanningStep=ObjectiveStep&{instruction:string;tool?:MissionTool};

function slots(tools:readonly MissionTool[]){
  return new Map(tools.flatMap((spec,index)=>{
    const toolId=effectKind(spec);
    return resolveRegisteredTool({toolId,schemaVersion:toolSchemaVersion,args:spec},"MISSION_STEP")
      ?[["work_tool_"+index,{toolId,schemaVersion:toolSchemaVersion,spec}] as const]:[];
  }));
}

/** Model sees only handles and bounded capability descriptors, not underlying
 * write content/IDs. Arguments never originate in model output. */
export function planningCatalog(tools:readonly MissionTool[]){
  return [...slots(tools)].map(([key,{toolId,schemaVersion,spec}])=>({key,toolId,schemaVersion,
    ...(spec.kind==="artifact"?{format:spec.format}:spec.kind==="workspace_write"?{action:spec.input.action}:spec.kind==="image"?{capability:spec.original?"edit private image":"generate private image"}:{})}));
}

export function resolvePlanningPage(steps:z.infer<typeof plannerOutput>["steps"],tools:readonly MissionTool[],page:string,dynamic:boolean){
  const registered=slots(tools),out:PlanningStep[]=[];
  for(const step of steps){
    const deps=[page,...step.dependsOn];
    if("instruction" in step){
      if(dynamic&&/^work_tool_/.test(step.key))return null;
      out.push({key:step.key,kind:"COGNITIVE",dependsOn:deps,instruction:step.instruction});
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
      out.push({key:step.key,kind:"TOOL",dependsOn:drafts,instruction:"Render the authorized document sections in their declared order",tool:spec});
    }else if(spec.kind==="artifact"){
      const draft="draft_"+step.key;
      out.push({key:draft,kind:"COGNITIVE",dependsOn:deps,instruction:artifactDraft(spec)});
      out.push({key:step.key,kind:"TOOL",dependsOn:[draft],instruction:"Render authorized private artifact",tool:spec});
    }else if(spec.kind==="workspace_write"||spec.kind==="image"){
      out.push({key:step.key,kind:"TOOL",dependsOn:deps,instruction:"Await exact owner approval, then execute authorized "+spec.kind,tool:spec});
    }else if(spec.kind==="runner"){
      out.push({key:step.key,kind:"TOOL",dependsOn:deps,instruction:"Await exact owner approval, then dispatch the authorized Agent Runner job",tool:spec});
    }else return null;
  }
  return out;
}
