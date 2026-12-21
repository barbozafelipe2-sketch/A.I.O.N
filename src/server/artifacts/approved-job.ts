import {createHmac,timingSafeEqual,randomUUID} from "node:crypto";
import {z} from "zod";
import type {AuthPool,AuthClient} from "../auth/identity.js";
import type {Runtime} from "../http/runtime.js";
import {DurableDispatch} from "../budget/durable-dispatch.js";
import {PostgresControls} from "../budget/postgres-controls.js";
import {netlifyIndependentJournal} from "../journal/blob-journal.js";
import {netlifyPrivateObjects} from "../storage/private-object-store.js";
import {fileLimit} from "../files/codec.js";
import {digest,job} from "./capabilities.js";
import {dispatchCapabilityJob} from "./capability-dispatch.js";
import {persistImageArtifact} from "./image-artifact.js";
import {imageGatewayConfig} from "../media/gateway-image.js";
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


const envelope=z.discriminatedUnion("action",[
 z.object({action:z.literal("quote"),job}).strict(),
 z.object({action:z.literal("confirm"),job,expires:z.number().int().safe(),signature:z.string().regex(/^[a-f0-9]{64}$/),approve:z.literal(true)}).strict(),
 z.object({action:z.literal("recover"),operation:z.string().uuid()}).strict()
]);
export async function approvedJob(rt:Runtime,user:string,session:string,raw:unknown,signal:AbortSignal){
 const pool=rt.authPool,secret=rt.config.sessionSecret;
 if(!pool||!secret)throw Error("CAPABILITY_DENIED");
 const input=envelope.parse(raw);
 const objects=netlifyPrivateObjects(fileLimit);
 if(input.action==="recover"){
   const {rows:[saved]}=await pool.query<{result_ref:string;tool_id:string;params_hash:string;reservation_id:string;status:string}>(`SELECT t.result_ref,o.tool_id,o.params_hash,r.id AS reservation_id,t.status FROM tasks t
    JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id AND o.id=t.id
    JOIN budget_reservations r ON r.user_id=o.user_id AND r.operation_id=o.id AND r.attempt_no=1
    WHERE t.user_id=$1 AND t.id=$2 AND o.tool_id IN ('capability.image','capability.drive') AND t.kind='CAPABILITY' AND t.result_ref IS NOT NULL`,[user,input.operation]);
   if(!saved)throw Error("RESULT_PENDING");
   const bytes=await objects.read({userId:user,objectId:input.operation,partNo:1},saved.result_ref);
   if(!bytes)throw Error("RESULT_PENDING");
   if(saved.status!=="COMPLETED"){
     const journal=netlifyIndependentJournal(),operationId=input.operation.toLowerCase();
     const receipt=await journal.getReceipt(operationId,1);
     if(receipt?.state!=="CONFIRMED"||receipt.metadata.resultHash!==saved.result_ref||
        receipt.metadata.paramsHash!==saved.params_hash||receipt.metadata.reservationId!==saved.reservation_id)
       throw Error("RESULT_PENDING");
     await new DurableDispatch(pool,journal,undefined,{id:saved.tool_id,paramsHash:saved.params_hash})
       .settle({userId:user,operationId,attemptNo:1,reservationId:saved.reservation_id});
     await transaction(pool,async db=>{
       for(const table of ["tasks","steps"])await db.query("UPDATE "+table+" SET status='COMPLETED',lease_owner=NULL,lease_until=NULL,version=version+1 WHERE user_id=$1 AND id=$2 AND status IN ('RUNNING','RECONCILING')",[user,operationId]);
     });
   }
   return saved.tool_id==="capability.image"?{kind:"image" as const,bytes}:{kind:"drive" as const,value:JSON.parse(Buffer.from(bytes).toString())};
 }
 const req=input.job;
 if(req.kind==="runner")throw Error("RUNNER_DISABLED");
 if(req.owner!==user)throw Error("CAPABILITY_OWNER_MISMATCH");
 const image=req.kind==="image",tool="capability."+req.kind;
 const cost=image?Number(process.env.AION_FIXED_IMAGE_MICROUSD):0;
 if(image&&(!Number.isSafeInteger(cost)||cost<=0||(rt.config.budget.enforceLimits!==false&&cost>rt.config.budget.missionLimitMicrousd)||
    req.slot!==rt.config.modelImageId||!imageGatewayConfig(rt.config.modelImageId)))throw Error("IMAGE_DISABLED");
 if(!image&&(process.env.AION_DRIVE_ZERO_COST!=="1"||process.env.AION_DRIVE_DELIVERY_HOMOLOGATED!=="1"||
    req.folder!==process.env.AION_DRIVE_FOLDER_ID))throw Error("DRIVE_DISABLED");
 const id=req.operation.toLowerCase(),expires=input.action==="quote"?Math.min(req.deadline,Date.now()+120000):input.expires;
 if(expires<=Date.now()||req.deadline>Date.now()+3600000||id!==req.operation)throw Error("CAPABILITY_DENIED");
 const paramsHash=digest(JSON.stringify({...req,ceiling:cost}));
 const resource=JSON.stringify({session,id,paramsHash,expires,cost});
 const signature=createHmac("sha256",secret).update("artifact-v1:"+resource).digest("hex");
 if(input.action==="quote")return {kind:"quote" as const,value:{job:{...req,ceiling:cost},expires,signature}};
 if(req.ceiling!==cost||!timingSafeEqual(Buffer.from(signature),Buffer.from(input.signature)))throw Error("CAPABILITY_DENIED");
 // A zero-marginal-cost Drive write holds one microdollar until verified.
 const p={paramsHash,maxMicros:Math.max(1,cost)},pricingVersion="fixed-"+req.kind+"-"+cost;
 const worker="asset-"+randomUUID(),lease={worker,taskFence:1,stepFence:1};
  const epoch=await transaction(pool,async db=>{
    const {rows:[control]}=await db.query<{control_epoch:number}>(`SELECT control_epoch FROM system_controls
      WHERE user_id=$1 AND dispatch_enabled AND clock_timestamp()<to_timestamp($2::float8/1000) FOR UPDATE`,[user,expires]);
    if(!control)throw Error("CONSENT_INVALID");
    const inserted=await db.query(`INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,status,lease_owner,lease_until,fence)
      VALUES($1,$2,'CAPABILITY','Artefato','Entrega autorizada',$3::jsonb,'RUNNING',$4,LEAST(now()+interval '90 seconds',to_timestamp($5::float8/1000)),1)
      ON CONFLICT(id) DO NOTHING RETURNING id`,[id,user,JSON.stringify({paramsHash:p.paramsHash,expires}),worker,expires]);
    if(!inserted.rows.length)return null;
    await db.query(`INSERT INTO plan_versions(id,user_id,task_id,version_no,objective,expected_result,criteria,
      dependencies,constraints,hypotheses,strategy,alternatives,estimated_cost_microusd,review_condition,reason)
      VALUES($1,$2,$1,1,'Capability','Result','[]','[]','[]','[]','Gateway','[]',$3,'Receipt required','User confirmed')`,[id,user,p.maxMicros]);
    await db.query(`INSERT INTO steps(id,user_id,task_id,plan_version_id,step_key,kind,status,lease_owner,lease_until,fence)
      VALUES($1,$2,$1,$1,'capability','TOOL','RUNNING',$3,now()+interval '90 seconds',1)`,[id,user,worker]);
    await db.query(`INSERT INTO operations(id,user_id,task_id,step_id,tool_id,tool_version,params_hash,risk,status,correlation_key)
      VALUES($1,$2,$1,$1,$5,1,$3,'MEDIUM','PREPARED',$4)`,[id,user,p.paramsHash,tool+":"+id,tool]);

    await db.query(`INSERT INTO approvals(id,user_id,operation_id,task_id,action,resource,params_hash,max_cost_microusd,consumed_cost_microusd,nonce_hash,status,expires_at,approved_at,decided_by)
      VALUES($1,$2,$1,$1,$3,$4,$5,$6,0,$7,'APPROVED',to_timestamp($8::float8/1000),now(),$9)`,
      [id,user,tool,resource,paramsHash,p.maxMicros,digest(signature),expires,user]);
    await db.query("UPDATE operations SET approval_id=id WHERE user_id=$1 AND id=$2",[user,id]);
    return control.control_epoch;
  });
  if(epoch===null)throw Error("RESULT_PENDING");

  const journal=netlifyIndependentJournal(),controls=new PostgresControls(pool,rt.config.budget);
  const dispatch=new DurableDispatch(pool,journal,undefined,{id:tool,paramsHash});
  const quote=p.maxMicros;
  const finish=async(status:string)=>{
    await transaction(pool,async db=>{
      for(const table of ["steps","tasks"])await db.query("UPDATE "+table+" SET status=$3,lease_owner=NULL,lease_until=NULL,version=version+1 WHERE user_id=$1 AND id=$2 AND lease_owner=$4 AND status='RUNNING'",[user,id,status,worker]);
    });
  }
  const hold=await controls.reserve({userId:user,operationId:id,attemptNo:1,quote,pricingVersion,expectedEpoch:epoch,lease})
   .catch(async error=>{await finish("BLOCKED");throw error});
  const ref={userId:user,operationId:id,attemptNo:1,reservationId:hold.id};
  const metadata={reservationId:hold.id,pricingVersion,paramsHash};
  try{
    await journal.appendIntent({operationId:id,attemptNo:1,maxCostMicrousd:quote,recordedAt:Date.now(),metadata});
    const allowed=await dispatch.authorize(ref,lease,quote,pricingVersion,undefined,async(db,approval)=>{
      if(approval!==id||signal.aborted)return false;
      const result=await db.query(`UPDATE approvals SET status='CONSUMED',consumed_dispatches=1,consumed_cost_microusd=$6,
       consumed_at=clock_timestamp(),version=version+1 WHERE id=$1 AND user_id=$2 AND task_id=$1 AND operation_id=$1
       AND action=$3 AND resource=$4 AND params_hash=$5 AND max_cost_microusd=$6 AND status='APPROVED'
       AND expires_at>clock_timestamp() AND consumed_dispatches=0 AND max_dispatches=1
       AND EXISTS(SELECT 1 FROM sessions WHERE id=$7 AND user_id=$2 AND revoked_at IS NULL AND expires_at>clock_timestamp()) RETURNING id`,
       [id,user,tool,resource,paramsHash,quote,session]);
      if(!result.rows.length)return false;
      await db.query("INSERT INTO approval_dispatches(approval_id,operation_id,attempt_no,authorized_cost_microusd) VALUES($1,$1,1,$2)",[id,quote]);
      return true;
    });
    if(!allowed)throw Error("CAPABILITY_DENIED");
  }catch(error){
    await controls.releaseBeforeDispatch(user,hold.id);
    await finish("BLOCKED");throw error;
  }
  let confirmed=false;
  try{
    const result=await dispatchCapabilityJob({rt,userId:user,sessionId:session},req,signal);
    const bytes=result.kind==="image"?result.bytes:Buffer.from(JSON.stringify(result.value));
    // Bloco 4/7 (AION-006): a generated image becomes a first-class READY
    // artifact (library, readPrivate, Drive delivery) before the result is
    // journaled as confirmed. A persistence failure keeps the outcome
    // unconfirmed below — the reservation is never settled on an image
    // that exists only as raw capability bytes.
    if(result.kind==="image")await persistImageArtifact(pool,user,
      {id,taskRef:id,nameStem:"aion-image-"+id.slice(0,8),bytes:result.bytes});
    const saved=await objects.put({userId:user,objectId:id,partNo:1},bytes);
    await pool.query("UPDATE tasks SET result_ref=$3 WHERE user_id=$1 AND id=$2 AND kind='CAPABILITY'",[user,id,saved.sha256]);
    await journal.appendReceipt({operationId:id,attemptNo:1,state:"CONFIRMED",recordedAt:Date.now(),
     metadata:{...metadata,actualMicrousd:result.kind==="image"?(result.estimatedMicrousd??cost):cost,accuracy:"ESTIMATED",resultHash:saved.sha256}});
    confirmed=true;
    await dispatch.settle(ref);
    await finish("COMPLETED");
    return result;
  }catch{
    if(!confirmed){
      await journal.appendReceipt({operationId:id,attemptNo:1,state:"UNCERTAIN",recordedAt:Date.now(),metadata});
      await dispatch.markUncertain(ref);
    }
    await finish("RECONCILING");
    throw Error("RESULT_PENDING");
  }
}
