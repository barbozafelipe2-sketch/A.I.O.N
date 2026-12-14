import {z} from "zod";
import {job} from "../artifacts/capabilities.js";
import {workspaceWriteInput} from "../integrations/workspace/hosted-write.js";
const uuid=z.string().uuid();
const artifact=z.enum(["pdf","docx","pptx","xlsx","zip","csv","json"]);
const runner=job.options[1].omit({kind:true,owner:true,operation:true,deadline:true}).strict();
export const missionTool=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("artifact"),format:artifact,name:z.string().trim().min(1).max(120),instruction:z.string().trim().min(1).max(2000)}).strict(),
  z.object({kind:z.literal("workspace_write"),input:workspaceWriteInput}).strict(),
  z.object({kind:z.literal("runner"),request:runner}).strict(),
]);
export type MissionTool=z.infer<typeof missionTool>;
export const missionTools=z.array(missionTool).max(8);
export const toolApproval=z.object({sessionId:uuid,expiresAt:z.number().int().positive(),paramsHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export const preparedTool=z.object({spec:missionTool,operationId:uuid,value:z.unknown().optional(),approval:toolApproval.optional()}).strict();
export type PreparedTool=z.infer<typeof preparedTool>;
export const missionStepInput=z.object({instruction:z.string().min(1).max(24000),childId:uuid.optional(),tool:missionTool.optional(),prepared:preparedTool.optional()}).strict();
export const missionToolReceipt=z.object({operationId:uuid,kind:z.enum(["artifact","workspace_write","runner"]),paramsHash:z.string().regex(/^[a-f0-9]{64}$/),actualMicrousd:z.number().int().nonnegative().safe(),value:z.unknown()}).strict();
export type MissionToolReceipt=z.infer<typeof missionToolReceipt>;
export function artifactDraft(spec:Extract<MissionTool,{kind:"artifact"}>){
  const shape=spec.format==="csv"?'{"columns":["column"],"rows":[["value"]]}':spec.format==="zip"?'[{"name":"file.txt","text":"content"}]':spec.format==="xlsx"?'[["header"],["value"]]':spec.format==="json"?'any valid JSON value':'["paragraph or slide text","next paragraph"]';
  return "Prepare content for "+spec.format+" file "+spec.name+". Return only valid JSON in this exact shape: "+shape+". Task: "+spec.instruction;
}
export function effectKind(spec:MissionTool){return spec.kind==="artifact"?"mission.artifact":spec.kind==="runner"?"mission.runner":"mission.workspace_write";}
export function needsApproval(spec:MissionTool){return spec.kind!=="artifact";}
export function toolParams(p:PreparedTool){return {spec:p.spec,operationId:p.operationId,...(p.value===undefined?{}:{value:p.value})};}
