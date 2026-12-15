import {createHash} from "node:crypto";
import {z} from "zod";
import type {AuthClient} from "../auth/identity.js";
import {getNativeContract,readRoutineStatus,readExecutionProof,readContextAnchor,recallMemories} from "./native-contracts.js";
import {approvedContract,contractIdentity,nativeContractQuota,runApprovedContract} from "./native-contracts-runtime.js";

// Owner explicitly selects exact versions; the planner cannot add a skill,
// supply its arguments, expand scope or invoke the Guardião. Memory recall
// content is excluded until a revocable provenance receipt is available.
export const missionNativeSkill=z.object({
  skillId:z.enum(["protecao-de-orcamento-e-quotas","vigia","ancora","prova-de-execucao","find-skills","contrato-anti-vagueza","knowledge-retrieval"]),
  approvalRef:z.string().uuid(),version:z.number().int().positive(),
  input:z.unknown(),
}).strict().refine(value=> {
  const contract=getNativeContract(value.skillId);
  try{return !!contract&&Buffer.byteLength(JSON.stringify(value.input)??"","utf8")<=4096&&contract.inputSchema.safeParse(value.input).success;}catch{return false;}
},"MISSION_NATIVE_SKILL_INPUT_INVALID");
export const missionNativeSkills=z.array(missionNativeSkill).max(7).refine(values=>new Set(values.map(x=>x.skillId)).size===values.length,"DUPLICATE_MISSION_SKILL");
type Grant=z.infer<typeof missionNativeSkill>;
const hash=(x:string)=>createHash("sha256").update(x,"utf8").digest("hex");
const requestHash=(grant:Grant)=>hash(JSON.stringify(grant));
const receipt=z.object({schemaVersion:z.literal(1),skillId:z.string(),approvalRef:z.string().uuid(),
  approvalVersion:z.number().int().positive(),sourceRef:z.string(),requestSha256:z.string().regex(/^[a-f0-9]{64}$/),
  resultText:z.string(),resultSha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export async function validMissionSkillGrant(db:AuthClient,userId:string,grant:Grant){
  const contract=getNativeContract(grant.skillId);
  if(!contract)return false;
  const approval=await approvedContract(db,userId,contract,true);
  return approval?.approvalRef===grant.approvalRef&&approval.version===grant.version;
}
export async function executeMissionNativeSkill(db:AuthClient,scope:{userId:string;taskId:string;conversationId:string;projectId:string|null},grant:Grant){
  if(scope.projectId!==null)return null;
  const contract=getNativeContract(grant.skillId);
  const identity=contract&&contractIdentity(contract);
  if(!contract||!identity||!await nativeContractQuota(db,scope.userId,grant.skillId))return null;
  const input=contract.inputSchema.parse(grant.input);
  const result=await runApprovedContract(db,{userId:scope.userId,taskId:scope.taskId,
    approvalRef:grant.approvalRef,version:grant.version,contract},async()=>{
    const raw=grant.skillId==="vigia"?await readRoutineStatus(db,scope.userId,true):
      grant.skillId==="ancora"?await readContextAnchor(db,scope.userId,scope.conversationId):
      grant.skillId==="prova-de-execucao"?await readExecutionProof(db,scope.userId,z.object({taskId:z.string().uuid()}).strict().parse(input),true):
      await contract.run(db,scope.userId,input);
    const parsed=contract.outputSchema.parse(raw);
    if(Buffer.byteLength(JSON.stringify(parsed),"utf8")>8192)throw Error("MISSION_NATIVE_SKILL_RESULT_LIMIT");
    return parsed;
  });
  if(result===null)return null;
  const resultText=JSON.stringify(result);
  return receipt.parse({schemaVersion:1,skillId:grant.skillId,approvalRef:grant.approvalRef,
    approvalVersion:grant.version,sourceRef:identity.sourceRef,requestSha256:requestHash(grant),
    resultText,resultSha256:hash(resultText)});
}
export async function verifyMissionNativeSkill(db:AuthClient,userId:string,grant:Grant,raw:unknown){
  const r=receipt.parse(raw),contract=getNativeContract(grant.skillId);
  if(!contract||r.skillId!==grant.skillId||r.approvalRef!==grant.approvalRef||r.approvalVersion!==grant.version||
    r.sourceRef!==contractIdentity(contract)?.sourceRef||r.requestSha256!==requestHash(grant)||
    hash(r.resultText)!==r.resultSha256||Buffer.byteLength(r.resultText,"utf8")>8192||
    !await validMissionSkillGrant(db,userId,grant))throw Error("MISSION_NATIVE_SKILL_RECEIPT_INVALID");
  const saved=contract.outputSchema.parse(JSON.parse(r.resultText));
  // Re-query the exact authorized search before reuse. A changed, forgotten,
  // expired or superseded result invalidates this receipt instead of leaking
  // an old excerpt. No new model call or effect is executed.
  if(grant.skillId==="knowledge-retrieval"){
    const current=await recallMemories(db,userId,z.object({query:z.string().min(1).max(120),limit:z.number().int().min(1).max(10).default(10)}).strict().parse(grant.input));
    if(hash(JSON.stringify(current))!==hash(JSON.stringify(saved)))throw Error("MISSION_MEMORY_RECEIPT_REVOKED");
  }
  return JSON.stringify({skillId:r.skillId,approvalVersion:r.approvalVersion,result:JSON.parse(r.resultText),resultSha256:r.resultSha256});
}
