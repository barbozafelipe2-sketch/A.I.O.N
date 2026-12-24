import {investigationDescriptions} from "../chat/investigation-contract.js";
import {githubInvestigationArgs} from "../integrations/github/investigation-tools.js";
import {investigationWebArgs} from "../chat/investigation-web.js";
import {investigationSkillArgs} from "../skills/investigation-skill-contract.js";
import {investigationMemoryArgs} from "../chat/investigation-memory.js";
import {researchMode} from "../chat/research-intent.js";
import {z} from "zod";
import {job} from "../artifacts/capabilities.js";
import {workspaceWriteInput} from "../integrations/workspace/hosted-write.js";
const uuid=z.string().uuid();
const artifactFormat=z.enum(["pdf","docx","pptx","xlsx","zip","csv","json","html"]);
const runnerRequest=job.options[1].omit({kind:true,owner:true,operation:true,deadline:true}).strict();
export const missionTool=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("artifact"),format:artifactFormat,name:z.string().trim().min(1).max(120),instruction:z.string().trim().min(1).max(2000)}).strict(),
  z.object({kind:z.literal("workspace_write"),input:workspaceWriteInput}).strict(),
  z.object({kind:z.literal("runner"),request:runnerRequest}).strict(),
  z.object({kind:z.literal("image"),nameStem:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/),prompt:z.string().trim().min(1).max(8000),slot:z.string().min(1).max(120),ceiling:z.number().int().positive().safe(),original:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict(),
]);
export type MissionTool=z.infer<typeof missionTool>;

export const toolSchemaVersion="1" as const;
export const chatToolIds=["aion_recent_chat_status","aion_recent_mission_status","aion_skill_task_status","aion_approved_external_read"] as const;
export const missionToolIds={artifact:"mission.artifact",runner:"mission.runner",workspace_write:"mission.workspace_write",image:"mission.image"} as const;
export const chatContractIds=["aion_skill_budget_status","aion_skill_routine_status","aion_skill_context_anchor","aion_skill_memory_recall","aion_skill_execution_proof","aion_skill_catalog_search","aion_skill_request_check"] as const;
export const scopedSkillSelector="aion_skill_use" as const;
export const semanticSkillArgs=z.object({skill:z.enum(chatContractIds),query:z.string().trim().min(1).max(120).optional()}).strict();
export const chatToolDescriptions:Readonly<Record<typeof chatToolIds[number]|typeof chatContractIds[number],string>>={
  aion_recent_chat_status:"Read recent account chat task statuses and impediments.",
  aion_recent_mission_status:"Read recent account mission progress and pending work.",
  aion_skill_task_status:"Read approved task status evidence.",
  aion_approved_external_read:"Read a server-bound public web source or connected Google/GitHub resource with its current permission. Select from the meaning of the request, not trigger words.",
  aion_skill_budget_status:"Read current budget usage and spending history.",
  aion_skill_routine_status:"Read scheduled account routines and their status.",
  aion_skill_context_anchor:"Read this conversation's continuity anchor.",
  aion_skill_memory_recall:"Retrieve confirmed personal memories; use a short literal topic from the current request.",
  aion_skill_execution_proof:"Inspect execution evidence for the task named by the owner or the most recent task in this conversation.",
  aion_skill_catalog_search:"Find skills by literal topic from the current request.",
  aion_skill_request_check:"Check whether the owner's current request is sufficiently clear."
};
const empty=z.object({}).strict();
const registry={
  aion_investigate_repository:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:githubInvestigationArgs},
  aion_open_public_source:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:investigationWebArgs},
  aion_investigate_skill:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:investigationSkillArgs},
  aion_investigation_memory:{channel:"BRAIN_PROPOSAL",risk:"INTERNAL_REVERSIBLE",args:investigationMemoryArgs},
  [chatToolIds[0]]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:empty},
  [chatToolIds[1]]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:empty},
  [chatToolIds[2]]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:empty},
  [chatToolIds[3]]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:z.object({query:z.string().trim().min(3).max(240).optional(),researchMode:researchMode.optional(),locality:z.string().trim().min(3).max(80).optional()}).strict()},
  [scopedSkillSelector]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:semanticSkillArgs},
  [chatContractIds[0]]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:empty},
  [chatContractIds[1]]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:empty},
  [chatContractIds[2]]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:empty},
  [chatContractIds[3]]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:empty},
  [chatContractIds[4]]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:empty},
  [chatContractIds[5]]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:empty},
  [chatContractIds[6]]:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",args:empty},
  aion_chat_status_snapshot:{channel:"APPROVED_OBJECTIVE",risk:"READ_ONLY",args:empty},
  aion_mission_status_snapshot:{channel:"APPROVED_OBJECTIVE",risk:"READ_ONLY",args:empty},
  [missionToolIds.artifact]:{channel:"MISSION_STEP",risk:"INTERNAL_REVERSIBLE",args:missionTool.options[0]},
  [missionToolIds.workspace_write]:{channel:"MISSION_STEP",risk:"EXTERNAL_WRITE",args:missionTool.options[1]},
  [missionToolIds.runner]:{channel:"MISSION_STEP",risk:"EXTERNAL_WRITE",args:missionTool.options[2]},
  [missionToolIds.image]:{channel:"MISSION_STEP",risk:"EXTERNAL_WRITE",args:missionTool.options[3]},
} as const;
/** The registry is the authority for executable IDs. The manifest derives
 * from it, rather than promising a parallel set of unimplemented adapters. */
export function registeredToolDefinitions(){
  return Object.entries(registry).map(([id,entry])=>({
    id,version:toolSchemaVersion,channel:entry.channel,risk:entry.risk,
    description:Object.hasOwn(investigationDescriptions,id)?investigationDescriptions[id as keyof typeof investigationDescriptions]:Object.hasOwn(chatToolDescriptions,id)?chatToolDescriptions[id as keyof typeof chatToolDescriptions]:id,
    inputSchema:entry.args,
  }));
}
export type ToolId=keyof typeof registry;
export type ToolChannel=typeof registry[ToolId]["channel"];
const trustedScope=z.object({userId:uuid,taskId:uuid}).strict();
type Invocation={toolId:string;schemaVersion:string;args:unknown};
export function resolveRegisteredTool(call:Invocation,channel:ToolChannel){
  const id=call.toolId as ToolId;
  if(call.schemaVersion!==toolSchemaVersion||!Object.hasOwn(registry,id))return null;
  const entry=registry[id];
  return entry.channel===channel&&entry.args.safeParse(call.args).success?{id,risk:entry.risk}:null;
}

/** Dispatch only a registered exact-version invocation for a trusted caller.
 * Entrypoints retain their DB authorization, consent, cost and receipt fences.
 * No handler can be supplied by a model or selected outside its channel. */
export function dispatchRegisteredTool<T>(call:Invocation,context:{userId:string;taskId:string;channel:ToolChannel},
    handles:Partial<Record<ToolId,()=>T>>):T{
  const {userId,taskId,channel}=context;
  const entry=resolveRegisteredTool(call,channel);
  if(!entry||!trustedScope.safeParse({userId,taskId}).success||!Object.hasOwn(handles,entry.id))throw Error("TOOL_NOT_REGISTERED");
  const handle=handles[entry.id];
  if(!handle)throw Error("TOOL_NOT_REGISTERED");
  return handle();
}
