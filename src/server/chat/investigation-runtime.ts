import {logEvent} from "../observability/log.js";
import {createHash} from "node:crypto";
import {z} from "zod";
import type {AuthClient,AuthPool} from "../auth/identity.js";
import {investigationRequest,type InvestigationRequest} from "./investigation-contract.js";
import {runInvestigationSkill,authorizeInvestigationSkill} from "../skills/investigation-skills.js";
import {recordInvestigationMemory,type InvestigationReceipt} from "./investigation-memory.js";

type Scope={userId:string;taskId:string;conversationId:string;projectId:string|null;worker:string;taskFence:number};
export type InvestigationInvocation={planVersion:number;request:InvestigationRequest;repeatRejected?:boolean};
export type SettledInvestigation=InvestigationReceipt&{planVersion:number;binding:string;request:InvestigationRequest;digest:string;repeatRejected?:boolean};
const route="CORE_CHAT_INVESTIGATION_V1";
const digest=(text:string)=>createHash("sha256").update(text).digest("hex");
const record=z.object({binding:z.string().length(64),kind:z.enum(["github","web","skill","memory"]),value:z.unknown(),digest:z.string().length(64)}).strict();
const key=(scope:Scope,version:number)=>scope.taskId+":"+version;
const binding=(scope:Scope,inv:InvestigationInvocation,sourceHash?:string)=>digest(JSON.stringify([scope.userId,scope.taskId,scope.conversationId,inv.planVersion,inv.request,Boolean(inv.repeatRejected),(inv.request.kind==="github"||inv.request.kind==="web")?sourceHash??null:null]));
async function tx<T>(pool:AuthPool,fn:(db:AuthClient)=>Promise<T>){const db=await pool.connect();try{await db.query("BEGIN");const result=await fn(db);await db.query("COMMIT");return result;}catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}}
async function live(db:Pick<AuthPool,"query">,scope:Scope,lock=false){
  if(scope.projectId!==null)return false;
  const {rows:[found]}=await db.query(`SELECT t.id FROM tasks t JOIN users u ON u.id=t.user_id AND u.status='ACTIVE'
    JOIN system_controls c ON c.user_id=t.user_id AND c.dispatch_enabled
    WHERE t.id=$1 AND t.user_id=$2 AND t.conversation_id=$3 AND t.kind='CHAT'
      AND t.project_id IS NULL AND t.root_task_id IS NULL AND t.status='RUNNING'
      AND t.lease_owner=$4 AND t.fence=$5 AND t.lease_until>clock_timestamp()
      AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
      AND (t.deadline_at IS NULL OR t.deadline_at>clock_timestamp())${lock?" FOR SHARE OF t,c,u":""}`,
    [scope.taskId,scope.userId,scope.conversationId,scope.worker,scope.taskFence]);
  return !!found;
}
type Stored={status:string;payload_hash:string;response_ref:string|null};
async function read(db:Pick<AuthPool,"query">,scope:Scope,inv:InvestigationInvocation,lock=false){
  const {rows:[row]}=await db.query<Stored>("SELECT status,payload_hash,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND expires_at>clock_timestamp()"+(lock?" FOR SHARE":""),[scope.userId,route,key(scope,inv.planVersion)]);
  return row;
}
function decode(row:Stored,inv:InvestigationInvocation,expected:string):SettledInvestigation{
  if(row.status!=="CONFIRMED"||row.payload_hash!==expected||!row.response_ref)throw Error("INVESTIGATION_RECEIPT_CHANGED");
  const saved=record.parse(JSON.parse(row.response_ref));
  if(saved.binding!==expected||saved.kind!==inv.request.kind||saved.digest!==digest(JSON.stringify(saved.value)))throw Error("INVESTIGATION_RECEIPT_CHANGED");
  return {...saved,planVersion:inv.planVersion,request:inv.request,...(inv.repeatRejected?{repeatRejected:true}:{})};
}
function compact(value:unknown){
  return Buffer.byteLength(JSON.stringify(value),"utf8")<=6400?value:{status:"RESULT_LIMIT_EXCEEDED",hint:"Narrow the read; no result content was retained."};
}
export async function resolveInvestigation(pool:AuthPool,scope:Scope,invocations:readonly InvestigationInvocation[],options:{
  sourceHash?:string;
  readExternal?:(request:InvestigationRequest,prior:readonly InvestigationReceipt[],live:()=>Promise<boolean>)=>Promise<unknown>;
  skillEnabled:boolean;
  seed?:readonly InvestigationReceipt[];
}):Promise<SettledInvestigation[]>{
  if(!await live(pool,scope))throw Error("INVESTIGATION_SCOPE_CHANGED");
  const results:SettledInvestigation[]=[];
  for(const inv of invocations){
    const request=investigationRequest.parse(inv.request);
    const expected=binding(scope,inv,options.sourceHash);
    const existing=await tx(pool,async db=>{
      if(!await live(db,scope,true))throw Error("INVESTIGATION_SCOPE_CHANGED");
      const previous=await read(db,scope,inv,true);
      if(previous)return previous;
      await db.query(`INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,status,expires_at)
       VALUES($1,$2,$3,$4,'PENDING',clock_timestamp()+interval '24 hours')`,[scope.userId,route,key(scope,inv.planVersion),expected]);
      return null;
    });
    if(existing?.status==="CONFIRMED"){results.push(decode(existing,inv,expected));continue;}
    if(existing&&existing.payload_hash!==expected)throw Error("INVESTIGATION_RECEIPT_CHANGED");
    // If interrupted after a claim, never repeat an ambiguous request. A
    // subsequent decision sees the gap and may examine another source.
    let value:unknown={status:"UNAVAILABLE",reason:existing?"PREVIOUS_READ_OUTCOME_UNKNOWN":inv.repeatRejected?"DUPLICATE_REQUEST_NOT_REPEATED":"TOOL_UNAVAILABLE"};
    if(!existing&&!inv.repeatRejected){
      try{
        if(request.kind==="memory")value=recordInvestigationMemory(request.args,[...options.seed??[],...results]);
        else if(request.kind==="skill"&&options.skillEnabled)value=await runInvestigationSkill(pool,{userId:scope.userId,taskId:scope.taskId,projectId:scope.projectId},request.args);
        else if((request.kind==="github"||request.kind==="web")&&options.readExternal)value=await options.readExternal(request,results,()=>live(pool,scope));
      }catch{value={status:"UNAVAILABLE",reason:"READ_FAILED_OR_NOT_AUTHORIZED"};}
    }
    value=compact(value);
    const saved={binding:expected,kind:request.kind,value,digest:digest(JSON.stringify(value))};
    await tx(pool,async db=>{
      if(!await live(db,scope,true))throw Error("INVESTIGATION_SCOPE_CHANGED");
      const {rows}=await db.query(`UPDATE api_idempotency SET status='CONFIRMED',response_ref=$5 WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND payload_hash=$4 AND status='PENDING' RETURNING request_id`,
        [scope.userId,route,key(scope,inv.planVersion),expected,JSON.stringify(saved)]);
      if(!rows.length)throw Error("INVESTIGATION_RECEIPT_CHANGED");
    });
    const status=(value as {status?:unknown}|null)?.status;
    const safeStatus=typeof status==="string"&&["OK","READ","AVAILABLE","SAVED","REJECTED","UNAVAILABLE","UNAUTHORIZED_SOURCE","LOGIN_REQUIRED","BROWSER_ACCESS_RESTRICTED","REDIRECT_REQUIRED","RENDER_REQUIRED","ALREADY_READ","SOURCE_REVIEW_REQUIRED","SOURCE_UNAVAILABLE","RESULT_LIMIT_EXCEEDED"].includes(status)?status:"UNAVAILABLE";
    logEvent({requestId:scope.taskId,event:"chat.investigation.tool",outcome:request.kind.toUpperCase()+"_"+safeStatus});
    results.push({...saved,planVersion:inv.planVersion,request,...(inv.repeatRejected?{repeatRejected:true}:{})});
  }
  return results;
}
export async function authorizeInvestigation(db:AuthClient,scope:Scope,results:readonly SettledInvestigation[],sourceHash:string|undefined,skillEnabled:boolean){
  if(!await live(db,scope,true))return false;
  for(const result of results){
    const inv={planVersion:result.planVersion,request:result.request,...(result.repeatRejected?{repeatRejected:true}:{})};
    const row=await read(db,scope,inv,true);
    if(!row||JSON.stringify(decode(row,inv,binding(scope,inv,sourceHash)))!==JSON.stringify(result))return false;
    if(result.kind==="skill"){
      if(!skillEnabled)return false;
      const unavailable=z.object({status:z.literal("UNAVAILABLE"),reason:z.string()}).strict().safeParse(result.value).success;
      if(!unavailable&&!await authorizeInvestigationSkill(db,{userId:scope.userId,taskId:scope.taskId,projectId:scope.projectId},result.request.args,result.value))return false;
    }
  }
  return true;
}
