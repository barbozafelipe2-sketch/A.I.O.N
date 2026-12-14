import {z} from "zod";
import {missionTool,missionToolIds,resolveRegisteredTool,toolSchemaVersion,type MissionTool} from "../queue/tool-registry.js";
export {missionTool,type MissionTool};
const uuid=z.string().uuid();
export const missionTools=z.array(missionTool);
export const toolApproval=z.object({approvalId:uuid.optional(),sessionId:uuid,expiresAt:z.number().int().positive(),paramsHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export const preparedTool=z.object({spec:missionTool,operationId:uuid,budgetQuoteMicrousd:z.number().int().positive().safe().optional(),value:z.unknown().optional(),approval:toolApproval.optional()}).strict();
export type PreparedTool=z.infer<typeof preparedTool>;
const contextFragment=z.object({key:z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),offset:z.number().int().nonnegative().safe(),bytes:z.number().int().positive().safe()}).strict();
export type ContextFragment=z.infer<typeof contextFragment>;
export const missionStepInput=z.object({instruction:z.string().min(1).max(24000),childId:uuid.optional(),tool:missionTool.optional(),prepared:preparedTool.optional(),contextFragments:z.array(contextFragment).min(1).max(64).optional()}).strict();
export const missionToolReceipt=z.object({operationId:uuid,kind:z.enum(["artifact","workspace_write","runner"]),paramsHash:z.string().regex(/^[a-f0-9]{64}$/),actualMicrousd:z.number().int().nonnegative().safe(),proofKind:z.enum(["PRIVATE_ARTIFACT_DIGEST","AUTHENTICATED_WORKSPACE_RECEIPT"]).optional(),value:z.unknown()}).strict();
export type MissionToolReceipt=z.infer<typeof missionToolReceipt>;
export function artifactDraft(spec:Extract<MissionTool,{kind:"artifact"}>){
  const shape=spec.format==="csv"?'{"columns":["column"],"rows":[["value"]]}':spec.format==="zip"?'[{"name":"file.txt","text":"content"}]':spec.format==="xlsx"?'[["header"],["value"]]':spec.format==="json"?'any valid JSON value':'["paragraph or slide text","next paragraph"]';
  return "Prepare content for "+spec.format+" file "+spec.name+". Return only valid JSON in this exact shape: "+shape+". Task: "+spec.instruction;
}
export function effectKind(spec:MissionTool){return missionToolIds[spec.kind];}
export function needsApproval(spec:MissionTool){return resolveRegisteredTool({toolId:effectKind(spec),schemaVersion:toolSchemaVersion,args:spec},"MISSION_STEP")?.risk!=="INTERNAL_REVERSIBLE";}
export function toolParams(p:PreparedTool){return {spec:p.spec,operationId:p.operationId,...(p.value===undefined?{}:{value:p.value})};}
