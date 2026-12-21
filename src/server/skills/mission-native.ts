import {createHash} from "node:crypto";
import {z} from "zod";
import type {AuthClient} from "../auth/identity.js";
import {getNativeContract,readRoutineStatus,readExecutionProof,readContextAnchor,recallMemories} from "./native-contracts.js";
import {approvedContract,contractIdentity,nativeContractQuota,runApprovedContract} from "./native-contracts-runtime.js";

// Owner explicitly selects exact versions; the planner cannot add a skill,
// supply its arguments, expand scope or invoke the Guardião. Memory recall
// content is excluded until a revocable provenance receipt is available.
export const missionNativeSkill=z.object({
  skillId:z.enum(["protecao-de-orcamento-e-quotas","vigia","ancora","prova-de-execucao","find-skills","contrato-anti-vagueza","knowledge-retrieval","automatizador-seguro","data-analysis"]),
  approvalRef:z.string().uuid(),version:z.number().int().positive(),
  input:z.unknown(),
}).strict().refine(value=> {
  const contract=getNativeContract(value.skillId);
  try{return !!contract&&Buffer.byteLength(JSON.stringify(value.input)??"","utf8")<=4096&&contract.inputSchema.safeParse(value.input).success;}catch{return false;}
},"MISSION_NATIVE_SKILL_INPUT_INVALID");
export const missionNativeSkills=z.array(missionNativeSkill).max(9).refine(values=>new Set(values.map(x=>x.skillId)).size===values.length,"DUPLICATE_MISSION_SKILL");
type Grant=z.infer<typeof missionNativeSkill>;
type ReceiptScope={taskId:string;conversationId:string;projectId:string|null};
const projectSafe=new Set<Grant["skillId"]>(["ancora","find-skills","contrato-anti-vagueza","automatizador-seguro","data-analysis"]);
async function activeProject(db:AuthClient,userId:string,projectId:string){
  const {rows}=await db.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE",[userId,projectId]);
  return rows.length===1;
}
async function projectTaskBound(db:AuthClient,userId:string,scope:ReceiptScope){
  const {rows}=await db.query(`SELECT t.id FROM tasks t JOIN projects p ON p.user_id=t.user_id AND p.id=t.project_id
    WHERE t.user_id=$1 AND t.id=$2 AND t.kind='MISSION' AND t.conversation_id=$3 AND t.project_id=$4 AND p.status='ACTIVE'
    FOR SHARE OF t,p`,[userId,scope.taskId,scope.conversationId,scope.projectId]);
  return rows.length===1;
}
const hash=(x:string)=>createHash("sha256").update(x,"utf8").digest("hex");
const requestHash=(grant:Grant)=>hash(JSON.stringify(grant));
const receipt=z.object({schemaVersion:z.literal(1),skillId:z.string(),approvalRef:z.string().uuid(),
  approvalVersion:z.number().int().positive(),sourceRef:z.string(),requestSha256:z.string().regex(/^[a-f0-9]{64}$/),
  resultText:z.string(),resultSha256:z.string().regex(/^[a-f0-9]{64}$/),
  projectScope:z.object({taskId:z.string().uuid(),conversationId:z.string().uuid(),projectId:z.string().uuid()}).strict().optional()}).strict();
export async function validMissionSkillGrant(db:AuthClient,userId:string,grant:Grant,projectId:string|null=null){
  if(projectId!==null&&(!projectSafe.has(grant.skillId)||!await activeProject(db,userId,projectId)))return false;
  const contract=getNativeContract(grant.skillId);
  if(!contract)return false;
  const approval=await approvedContract(db,userId,contract,true);
  return approval?.approvalRef===grant.approvalRef&&approval.version===grant.version;
}
export async function executeMissionNativeSkill(db:AuthClient,scope:{userId:string;taskId:string;conversationId:string;projectId:string|null},grant:Grant){
  if(scope.projectId!==null&&(!projectSafe.has(grant.skillId)||!await projectTaskBound(db,scope.userId,scope)))return null;
  const contract=getNativeContract(grant.skillId);
  const identity=contract&&contractIdentity(contract);
  if(!contract||!identity||!await nativeContractQuota(db,scope.userId,grant.skillId))return null;
  const input=contract.inputSchema.parse(grant.input);
  const result=await runApprovedContract(db,{userId:scope.userId,taskId:scope.taskId,
    approvalRef:grant.approvalRef,version:grant.version,contract},async()=>{
    const raw=grant.skillId==="vigia"?await readRoutineStatus(db,scope.userId,true):
      grant.skillId==="ancora"?await readContextAnchor(db,scope.userId,scope.conversationId,scope.projectId??undefined):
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
    resultText,resultSha256:hash(resultText),...(scope.projectId===null?{}:{projectScope:{taskId:scope.taskId,conversationId:scope.conversationId,projectId:scope.projectId}})});
}
export async function verifyMissionNativeSkill(db:AuthClient,userId:string,grant:Grant,raw:unknown,scope?:ReceiptScope){
  const r=receipt.parse(raw),contract=getNativeContract(grant.skillId);
  const projectId=scope?.projectId??null;
  if(projectId===null?r.projectScope!==undefined:
    (!scope||!r.projectScope||r.projectScope.projectId!==projectId||r.projectScope.taskId!==scope.taskId||
      r.projectScope.conversationId!==scope.conversationId||!await projectTaskBound(db,userId,scope)))
    throw Error("MISSION_NATIVE_SKILL_RECEIPT_SCOPE");
  if(!contract||r.skillId!==grant.skillId||r.approvalRef!==grant.approvalRef||r.approvalVersion!==grant.version||
    r.sourceRef!==contractIdentity(contract)?.sourceRef||r.requestSha256!==requestHash(grant)||
    hash(r.resultText)!==r.resultSha256||Buffer.byteLength(r.resultText,"utf8")>8192||
    !await validMissionSkillGrant(db,userId,grant,projectId))throw Error("MISSION_NATIVE_SKILL_RECEIPT_INVALID");
  const saved=contract.outputSchema.parse(JSON.parse(r.resultText));
  if(scope&&projectId!==null&&grant.skillId==="ancora"){
    const current=await readContextAnchor(db,userId,scope.conversationId,projectId);
    if(hash(JSON.stringify(current))!==hash(JSON.stringify(saved)))throw Error("MISSION_NATIVE_SKILL_RECEIPT_INVALID");
  }
  // Re-query the exact authorized search before reuse. A changed, forgotten,
  // expired or superseded result invalidates this receipt instead of leaking
  // an old excerpt. No new model call or effect is executed.
  if(grant.skillId==="knowledge-retrieval"){
    const current=await recallMemories(db,userId,z.object({query:z.string().min(1).max(120),limit:z.number().int().min(1).max(10).default(10)}).strict().parse(grant.input));
    if(hash(JSON.stringify(current))!==hash(JSON.stringify(saved)))throw Error("MISSION_MEMORY_RECEIPT_REVOKED");
  }
  return JSON.stringify({skillId:r.skillId,approvalVersion:r.approvalVersion,result:JSON.parse(r.resultText),resultSha256:r.resultSha256});
}
