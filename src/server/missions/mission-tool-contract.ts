import {artifactFeatureEnabled} from "../artifacts/flags.js";
import {productionFeature} from "../config/production-feature.js";
import {imageGatewayConfig} from "../media/gateway-image.js";
import {z} from "zod";
import {missionTool,missionToolIds,resolveRegisteredTool,toolSchemaVersion,type MissionTool} from "../queue/tool-registry.js";
import {isChapterableFormat} from "./artifact-chapters.js";
export {missionTool,type MissionTool};
const uuid=z.string().uuid();
export const missionTools=z.array(missionTool);
export const toolApproval=z.object({approvalId:uuid.optional(),sessionId:uuid,expiresAt:z.number().int().positive(),paramsHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const artifactDraftRef=z.object({childId:uuid,messageId:uuid,sha256:z.string().regex(/^[a-f0-9]{64}$/),bytes:z.number().int().positive().safe()}).strict();
const artifactAssembly=z.object({chapters:z.array(z.object({key:z.string().min(1).max(80),sha256:z.string().regex(/^[a-f0-9]{64}$/),bytes:z.number().int().nonnegative().safe()}).strict()).min(1).max(64),
  consolidatedSha256:z.string().regex(/^[a-f0-9]{64}$/),consolidatedBytes:z.number().int().nonnegative().safe()}).strict();
export type ArtifactAssembly=z.infer<typeof artifactAssembly>;
export const preparedTool=z.object({spec:missionTool,operationId:uuid,budgetQuoteMicrousd:z.number().int().positive().safe().optional(),value:z.unknown().optional(),artifactSource:artifactDraftRef.optional(),artifactSources:z.array(artifactDraftRef).min(1).max(8).optional(),approval:toolApproval.optional(),assembly:artifactAssembly.optional()}).strict();
export type PreparedTool=z.infer<typeof preparedTool>;
// Fragment keys are step keys, plus exactly one reserved source: the
// mission objective itself ("$objective", objective-text.ts), whose
// fragments are sliced from the stored objective at advance time.
const contextFragment=z.object({key:z.string().regex(/^(\$objective|[a-z][a-z0-9_-]{0,63})$/),offset:z.number().int().nonnegative().safe(),bytes:z.number().int().positive().safe()}).strict();
export type ContextFragment=z.infer<typeof contextFragment>;
export const missionStepInput=z.object({instruction:z.string().min(1).max(24000),childId:uuid.optional(),tool:missionTool.optional(),prepared:preparedTool.optional(),contextFragments:z.array(contextFragment).min(1).max(64).optional()}).strict();
export const missionToolReceipt=z.object({operationId:uuid,kind:z.enum(["artifact","workspace_write","runner","image"]),paramsHash:z.string().regex(/^[a-f0-9]{64}$/),actualMicrousd:z.number().int().nonnegative().safe(),proofKind:z.enum(["PRIVATE_ARTIFACT_DIGEST","AUTHENTICATED_WORKSPACE_RECEIPT"]).optional(),value:z.unknown()}).strict();
export type MissionToolReceipt=z.infer<typeof missionToolReceipt>;
function artifactShape(spec:Extract<MissionTool,{kind:"artifact"}>){
  return spec.format==="html"?'{"title":"Page title","intro":"Short introduction","sections":[{"heading":"Section title","paragraphs":["Text"]}]}':spec.format==="csv"?'{"columns":["column"],"rows":[["value"]]}':spec.format==="zip"?'[{"name":"file.txt","text":"content"}]':spec.format==="xlsx"?'[["header"],["value"]]':spec.format==="json"?'any valid JSON value':'["paragraph or slide text","next paragraph"]';
}
export function artifactDraft(spec:Extract<MissionTool,{kind:"artifact"}>){
  const base="Prepare content for "+spec.format+" file "+spec.name+". Return only valid JSON in this exact shape: "+artifactShape(spec)+". Task: "+spec.instruction;
  // Chapterable formats may answer with a chapter outline instead of the
  // whole content in one response (artifact-chapters.ts): the runtime
  // then drafts each chapter as its own step and assembles them in order.
  if(spec.format==="html")return base+" Private offline single-page website. Provide plain text only. Use a .html filename; no scripts, remote resources, forms or publishing.";
  if(!isChapterableFormat(spec.format))return base;
  return base+" If the complete content is too long for a single response (for example a whole book), return instead only {\"chapters\":[\"<chapter title>\",...]} with one entry per chapter in order, at most 64 chapters; each chapter will then be drafted separately and assembled in order.";
}
export function artifactChapterDraft(spec:Extract<MissionTool,{kind:"artifact"}>,index:number,total:number,title:string){
  return "Write chapter "+(index+1)+" of "+total+" (\""+title+"\") of the content for "+spec.format+" file "+spec.name+". Return only valid JSON in this exact shape: "+artifactShape(spec)+", containing only this chapter's content. Task: "+spec.instruction;
}
export function effectKind(spec:MissionTool){return missionToolIds[spec.kind];}
export function needsApproval(spec:MissionTool){return resolveRegisteredTool({toolId:effectKind(spec),schemaVersion:toolSchemaVersion,args:spec},"MISSION_STEP")?.risk!=="INTERNAL_REVERSIBLE";}
export function toolParams(p:PreparedTool){return {spec:p.spec,operationId:p.operationId,...(p.value===undefined?{}:{value:p.value}),...(p.artifactSource?{artifactSource:p.artifactSource}:{}),...(p.artifactSources?{artifactSources:p.artifactSources}:{})};}

/** Cost is part of the owner-supplied immutable spec, hence also the approval hash. */
export function missionApprovalCeiling(spec:MissionTool){return spec.kind==="image"?spec.ceiling:spec.kind==="runner"?Math.max(1,spec.request.ceiling):1;}
export function missionImageQuote(env:Record<string,string|undefined>,slot:string|undefined){
  const cost=Number(env.AION_FIXED_IMAGE_MICROUSD);
  return productionFeature(env,"AION_MISSION_IMAGE_ENABLED")&&productionFeature(env,"AION_IMAGE_HOMOLOGATED")&&artifactFeatureEnabled(env)&&
    (env.APP_ENV!=="production"||imageGatewayConfig(slot,env)!==null)&&
    !!slot&&Number.isSafeInteger(cost)&&cost>0?{slot,ceiling:cost}:null;
}
