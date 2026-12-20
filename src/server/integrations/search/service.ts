import {createHmac,randomUUID,timingSafeEqual} from "node:crypto";
import type {AuthPool,AuthClient} from "../../auth/identity.js";
import {DurableDispatch} from "../../budget/durable-dispatch.js";
import {PostgresControls} from "../../budget/postgres-controls.js";
import type {BudgetLimits} from "../../budget/ledger.js";
import {netlifyIndependentJournal} from "../../journal/blob-journal.js";
import {netlifyPrivateObjects} from "../../storage/private-object-store.js";
import {planSearch,recordSearchCost,reserveSearch} from "./accounting.js";
import {requestSources,type SearchConfig} from "./transport.js";
import {projectPublicSearch} from "./public-evidence.js";
import {buildCitedSynthesis} from "./synthesis.js";
import {publicSearchFailureCode,type PublicSearchFailureCode} from "../../../shared/contracts/public-search-tool.js";
import {validLateReceipt} from "../../journal/journal.js";

type Context={pool:AuthPool;user:string;session:string;secret:string;gateway:SearchConfig;limits:BudgetLimits;
  parentChat?:{taskId:string;worker:string;fence:number}};

type Approval={id:string;expires:number;signature:string};
function proposal(ctx:Context,query:string,id:string,expires:number){
  const t=ctx.gateway.tariff;
  const prepared=planSearch(query,t,t);
  if(prepared.status!=="PREPARED")throw Error("PLAN_BLOCKED");
  if(ctx.limits.enforceLimits!==false&&prepared.quote.maxCostMicrousd>ctx.limits.missionLimitMicrousd)throw Error("INSUFFICIENT_BUDGET");
  const signature=createHmac("sha256",ctx.secret).update(JSON.stringify([
    "public-search-v1",ctx.user,ctx.session,id,expires,prepared.paramsHash,t,ctx.gateway.endpoint.href,...(ctx.parentChat?[ctx.parentChat.taskId]:[]),
  ])).digest("hex");
  return {id,expires,signature,query:prepared.body.input,paramsHash:prepared.paramsHash,
    maxMicros:prepared.quote.maxCostMicrousd,model:t.modelId};
}
export function quote(ctx:Context,query:string){
  return proposal(ctx,query,randomUUID(),Date.now()+120000);
}
// Only the owner-authenticated chat route calls this. The signed approval is
// internal: the browser cannot bypass ownership, dispatch or tariff checks.
export function executeFromChat(ctx:Context,query:string,id:string,deadlineMs=Date.now()+120000){
  const approval=proposal(ctx,query,id,Math.min(deadlineMs,Date.now()+120000));
  return execute(ctx,query,approval);
}
async function transaction<T>(pool:AuthPool,fn:(db:AuthClient)=>Promise<T>){
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const value=await fn(db);
    await db.query("COMMIT");
    return value;
  }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}
  finally{db.release();}
}

export async function execute(ctx:Context,query:string,consent:Approval){
  const {user,pool,gateway,limits}=ctx;
  const {id,expires,signature}=consent;
  const p=proposal(ctx,query,id,expires);
  if(expires<=Date.now()||!timingSafeEqual(Buffer.from(p.signature),Buffer.from(signature)))throw Error("CONSENT_INVALID");
  const worker="search-"+randomUUID(),lease={worker,taskFence:1,stepFence:1};
  // Both receipt creation and the final durable permit bind to the live session.
  // A logout or expired approval cannot reserve and dispatch a new external call.
  const authorizeSession=async (db:AuthClient)=>{
    const {rows}=await db.query(`SELECT id FROM sessions
      WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND expires_at>clock_timestamp()
        AND clock_timestamp()<to_timestamp($3::float8/1000) FOR SHARE`,[ctx.session,user,expires]);
    if(rows.length!==1)return false;
    if(!ctx.parentChat)return true;
    const parent=ctx.parentChat;
    const {rows:active}=await db.query(`SELECT id FROM tasks
      WHERE user_id=$1 AND id=$2 AND kind='CHAT' AND root_task_id IS NULL AND project_id IS NULL
        AND status='RUNNING' AND lease_owner=$3 AND fence=$4 AND lease_until>clock_timestamp()
        AND cancel_requested_at IS NULL AND pause_requested_at IS NULL FOR SHARE`,
      [user,parent.taskId,parent.worker,parent.fence]);
    return active.length===1;
  };
  const epoch=await transaction(pool,async db=>{
    const {rows:[control]}=await db.query<{control_epoch:number}>(`SELECT control_epoch FROM system_controls
      WHERE user_id=$1 AND dispatch_enabled AND clock_timestamp()<to_timestamp($2::float8/1000) FOR UPDATE`,[user,expires]);
    if(!control||!await authorizeSession(db))throw Error("CONSENT_INVALID");
    const inserted=await db.query(`INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,status,lease_owner,lease_until,fence)
      VALUES($1,$2,'PUBLIC_SEARCH','Pesquisa pública','Fontes públicas',$3::jsonb,'RUNNING',$4,LEAST(now()+interval '90 seconds',to_timestamp($5::float8/1000)),1)
      ON CONFLICT(id) DO NOTHING RETURNING id`,[id,user,JSON.stringify({paramsHash:p.paramsHash,expires}),worker,expires]);
    if(!inserted.rows.length){
      const prior=await db.query(`SELECT id FROM tasks
        WHERE user_id=$1 AND id=$2 AND kind='PUBLIC_SEARCH' AND project_id IS NULL
          AND acceptance->>'paramsHash'=$3 FOR SHARE`,[user,id,p.paramsHash]);
      if(!prior.rows.length)throw Error("SEARCH_RECEIPT_CONFLICT");
      return null;
    }
    await db.query(`INSERT INTO plan_versions(id,user_id,task_id,version_no,objective,expected_result,criteria,
      dependencies,constraints,hypotheses,strategy,alternatives,estimated_cost_microusd,review_condition,reason)
      VALUES($1,$2,$1,1,'Public search','Citations','[]','[]','[]','[]','Gateway','[]',$3,'Sources required','User confirmed')`,[id,user,p.maxMicros]);
    await db.query(`INSERT INTO steps(id,user_id,task_id,plan_version_id,step_key,kind,status,lease_owner,lease_until,fence)
      VALUES($1,$2,$1,$1,'search','SEARCH','RUNNING',$3,now()+interval '90 seconds',1)`,[id,user,worker]);
    await db.query(`INSERT INTO operations(id,user_id,task_id,step_id,tool_id,tool_version,params_hash,risk,status,correlation_key)
      VALUES($1,$2,$1,$1,'gateway.web_search',1,$3,'LOW','PREPARED',$4)`,[id,user,p.paramsHash,"search:"+id]);
    await db.query(`INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,'USER','SEARCH_CONSENT','OPERATION',$2,$3::jsonb,clock_timestamp())`,[user,id,JSON.stringify({
        paramsHash:p.paramsHash,expires,maxMicros:p.maxMicros,pricingVersion:gateway.tariff.pricingVersion,
      })]);
    return control.control_epoch;
  });
  if(epoch===null)return id;
  const journal=netlifyIndependentJournal();
  let permit:Awaited<ReturnType<typeof reserveSearch>>;
  try{
    permit=await reserveSearch(pool,journal,new PostgresControls(pool,limits),
      {userId:user,operationId:id,expectedEpoch:epoch,lease,authorizeSession},p.query,gateway.tariff,gateway.tariff);
  }catch(error){
    const code=publicSearchFailureCode.safeParse(error instanceof Error?error.message:null);
    await finish(pool,user,id,"BLOCKED",null,code.success?code.data:"SEARCH_NOT_AUTHORIZED");
    throw error;
  }
  let uncertainty:PublicSearchFailureCode="SEARCH_OUTCOME_UNCERTAIN";
  const result=await requestSources(gateway,permit).catch((error:unknown)=>{
    if(error instanceof Error&&(error.name==="TimeoutError"||error.name==="AbortError"))uncertainty="SEARCH_TIMEOUT";
    return null;
  });
  if(!result||result.cost===null){
    await recordSearchCost(pool,journal,permit.ref,null);
    // Preserve reconciliation and the existing hold; a timeout is NOT a retry permit.
    await pool.query(`UPDATE tasks SET reason_code=$3,version=version+1,updated_at=clock_timestamp()
      WHERE user_id=$1 AND id=$2 AND kind='PUBLIC_SEARCH' AND status='RECONCILING'`,[user,id,uncertainty]);
    return id;
  }
  let ref:string|null=null;
  const failure:PublicSearchFailureCode=result.evidence.status==="NO_USABLE_SOURCES"?"NO_RESULTS":
    result.evidence.status==="TIMEOUT"?"SEARCH_TIMEOUT":"SEARCH_RESULT_UNAVAILABLE";
  try{
    if(result.evidence.status==="SOURCES_AVAILABLE"){
      const candidate=Buffer.from(JSON.stringify({...result.evidence,synthesis:result.synthesis}));
      const payload=candidate.byteLength<=65536?candidate:Buffer.from(JSON.stringify({...result.evidence,synthesis:{status:"UNCITED",unknownUrls:[]}}));
      const saved=await netlifyPrivateObjects(65536).put({userId:user,objectId:id,partNo:1},payload);
      ref=saved.sha256;
      await pool.query(`UPDATE tasks SET result_ref=$3 WHERE user_id=$1 AND id=$2
        AND kind='PUBLIC_SEARCH' AND status='RUNNING' AND lease_owner=$4`,[user,id,ref,worker]);
    }
  }finally{
    const settled=await recordSearchCost(pool,journal,permit.ref,result.cost,undefined,"ESTIMATED");
    if(settled.status==="SETTLED")await finish(pool,user,id,ref?"COMPLETED":"FAILED",ref,ref?null:failure);
  }
  return id;
}
async function finish(pool:AuthPool,user:string,id:string,status:string,ref:string|null,reason:PublicSearchFailureCode|null=null){
  await transaction(pool,async db=>{
    const op=await db.query(`SELECT id FROM operations WHERE user_id=$1 AND id=$2 AND status=ANY($3::text[]) FOR UPDATE`,
      [user,id,status==="BLOCKED"?["PREPARED","NOT_EXECUTED"]:["CONFIRMED"]]);
    if(!op.rows.length)return;
    await db.query(`UPDATE steps SET status=$3,lease_owner=NULL,lease_until=NULL,version=version+1
      WHERE user_id=$1 AND id=$2 AND status IN ('RUNNING','RECONCILING')`,[user,id,status]);
    await db.query(`UPDATE tasks SET status=$3,result_ref=$4,reason_code=$5,lease_owner=NULL,lease_until=NULL,version=version+1,updated_at=now()
      WHERE user_id=$1 AND id=$2 AND status IN ('RUNNING','RECONCILING')`,[user,id,status,ref,reason]);
  });
}
// Retry settlement only after the independent journal confirms the amount.
// Never reissue the paid request, even when the original connection was lost.
export async function recoverSearch(pool:AuthPool,user:string,id:string){
  const {rows:[row]}=await pool.query<{result_ref:string|null;params_hash:string;reservation_id:string}>(`
    SELECT t.result_ref,o.params_hash,r.id AS reservation_id FROM tasks t
    JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id AND o.id=t.id
    JOIN budget_reservations r ON r.operation_id=o.id AND r.user_id=t.user_id AND r.attempt_no=1
    WHERE t.user_id=$1 AND t.id=$2 AND t.kind='PUBLIC_SEARCH' AND t.project_id IS NULL
      AND (t.status='RECONCILING' OR (t.status='RUNNING' AND t.lease_until<=clock_timestamp()))
      AND o.tool_id='gateway.web_search' AND o.status IN ('DISPATCHING','UNCERTAIN','CONFIRMED')`,[user,id]);
  if(!row)return false;
  const journal=netlifyIndependentJournal();
  const receipt=await journal.getReceipt(id,1);
  if(!receipt||receipt.metadata.paramsHash!==row.params_hash)return false;
  if(receipt.state==="UNCERTAIN"){
    const [intent,late]=await Promise.all([journal.getIntent(id,1),journal.getLateReceipt(id,1)]);
    if(!intent||!late||!validLateReceipt(late,receipt,intent)||intent.metadata.paramsHash!==row.params_hash)return false;
  }else if(receipt.state!=="CONFIRMED")return false;
  await new DurableDispatch(pool,journal,row.params_hash).settle({
    userId:user,operationId:id,attemptNo:1,reservationId:row.reservation_id,
  });
  // Cost settlement is independent of the usability of the stored answer.
  // Verify the original private object before claiming a recovered result.
  const recovered=row.result_ref?await netlifyPrivateObjects(65536).read({userId:user,objectId:id,partNo:1},row.result_ref).catch(()=>null):null;
  let usable=false;
  if(recovered){
    try{
      const data=JSON.parse(Buffer.from(recovered).toString("utf8"));
      usable=projectPublicSearch({status:"COMPLETED",searchedAt:data.searchedAt,sources:data.sources}).status==="SOURCES_AVAILABLE";
    }catch{usable=false;}
  }
  await finish(pool,user,id,usable?"COMPLETED":"FAILED",usable?row.result_ref:null,usable?null:"SEARCH_RESULT_UNAVAILABLE");
  return true;
}
export async function recent(pool:AuthPool,user:string,receipt?:string){
  const {rows}=await pool.query<{id:string;status:string;created:Date;amount:string|null;reason:string|null}>(`
    SELECT t.id,CASE WHEN t.status='RUNNING' AND t.lease_until<now() THEN 'RECONCILING' ELSE t.status END AS status,
      t.created_at AS created,l.amount_microusd::text AS amount,t.reason_code AS reason FROM tasks t
      LEFT JOIN cost_ledger l ON l.user_id=t.user_id AND l.event_key='settle:'||t.id::text||':1'
    WHERE t.user_id=$1 AND t.kind='PUBLIC_SEARCH' AND t.project_id IS NULL AND ($2::uuid IS NULL OR t.id=$2) ORDER BY t.created_at DESC,t.id LIMIT 20`,[user,receipt??null]);
  return rows.map(({reason,...row})=>{
    const checked=publicSearchFailureCode.safeParse(reason);
    return {...row,...(checked.success?{failureCode:checked.data}:{})};
  });
}
export async function sources(pool:AuthPool,user:string,id:string){
  const {rows:[task]}=await pool.query<{result_ref:string}>(`SELECT result_ref FROM tasks WHERE user_id=$1 AND id=$2
    AND kind='PUBLIC_SEARCH' AND project_id IS NULL AND status='COMPLETED'`,[user,id]);
  if(!task?.result_ref)return null;
  const bytes=await netlifyPrivateObjects(65536).read({userId:user,objectId:id,partNo:1},task.result_ref);
  if(!bytes)return null;
  const data=JSON.parse(Buffer.from(bytes).toString("utf8"));
  const evidence=projectPublicSearch({status:"COMPLETED",searchedAt:data.searchedAt,sources:data.sources});
  if(evidence.status!=="SOURCES_AVAILABLE")return null;
  // Old evidence has no synthesis; only revalidated, cited text can be shown.
  if(data.synthesis?.status==="CITED"){
    try{
      const synthesis=buildCitedSynthesis(evidence,{text:data.synthesis.text,citations:data.synthesis.sources.map((s:{url:string})=>({url:s.url})),...(data.synthesis.claims?{claims:data.synthesis.claims}:{})});
      if(synthesis.status==="CITED")return {...evidence,synthesis};
    }catch{/* leave the verified sources available */}
  }
  return evidence;
}
