import {createHash} from "node:crypto";
import type {AuthClient,AuthPool} from "../../auth/identity.js";
import {PostgresControls} from "../../budget/postgres-controls.js";
import {DurableDispatch} from "../../budget/durable-dispatch.js";
import type {BlobJournal} from "../../journal/blob-journal.js";
import {prepareGatewaySearchRequest} from "./gateway-search-request.js";

type Inputs=Parameters<typeof prepareGatewaySearchRequest>;
type Lease={worker:string;taskFence:number;stepFence:number};
type Ref={userId:string;operationId:string;attemptNo:number;reservationId:string};

// Server-only accounting. The caller must separately verify consent and tariff.
// No transport, credentials or public endpoint. Never journal the public query.
export function planSearch(...args:Inputs){
  const result=prepareGatewaySearchRequest(...args);
  if(result.status!=="PREPARED")return result;
  const paramsHash=createHash("sha256").update(JSON.stringify([result.body,args[1].slotVersion,result.quote])).digest("hex");
  return {...result,paramsHash};
}

export async function reserveSearch(pool:AuthPool,journal:BlobJournal,controls:PostgresControls,
  input:{userId:string;operationId:string;expectedEpoch:number;lease:Lease;authorizeSession?:(db:AuthClient)=>Promise<boolean>},...args:Inputs){
  const plan=planSearch(...args);
  if(plan.status!=="PREPARED")throw Error(plan.reason);
  const {paramsHash,quote:{maxCostMicrousd,pricingVersion}}=plan;
  const {userId,operationId}=input;
  const match=await pool.query(`SELECT id FROM operations WHERE user_id=$1 AND id=$2
    AND tool_id='gateway.web_search' AND params_hash=$3 AND risk='LOW' AND approval_id IS NULL`,
    [userId,operationId,paramsHash]);
  if(!match.rows.length)throw Error("SEARCH_SCOPE_MISMATCH");
  const hold=await controls.reserve({...input,attemptNo:1,quote:maxCostMicrousd,pricingVersion});
  const ref={userId,operationId,attemptNo:1,reservationId:hold.id};
  const dispatch=new DurableDispatch(pool,journal,paramsHash);
  try{
    await journal.appendIntent({operationId,attemptNo:1,maxCostMicrousd,recordedAt:Date.now(),
      metadata:{reservationId:hold.id,pricingVersion,paramsHash}});
    if(!await dispatch.authorize(ref,input.lease,maxCostMicrousd,pricingVersion,input.authorizeSession))throw Error("SEARCH_NOT_AUTHORIZED");
  }catch(error){
    // The SQL release refuses to release a dispatched attempt.
    await controls.releaseBeforeDispatch(userId,hold.id);
    throw error;
  }
  return {ref,body:plan.body};
}

// Trusted provider accounting only. Unknown charge keeps the reservation held.
export async function recordSearchCost(pool:AuthPool,journal:BlobJournal,ref:Ref,reportedMicrousd:number|null,lateResultHash?:string,accuracy:"REPORTED"|"ESTIMATED"="REPORTED"){
  const intent=await journal.getIntent(ref.operationId,ref.attemptNo);
  const hash=intent?.metadata.paramsHash,price=intent?.metadata.pricingVersion;
  if(typeof hash!=="string"||typeof price!=="string"||intent?.metadata.reservationId!==ref.reservationId)
    throw Error("SEARCH_INTENT_REQUIRED");
  const scoped=await pool.query(`SELECT id FROM operations WHERE user_id=$1 AND id=$2
    AND tool_id='gateway.web_search' AND params_hash=$3 AND status IN ('DISPATCHING','UNCERTAIN','CONFIRMED')`,
    [ref.userId,ref.operationId,hash]);
  if(!scoped.rows.length)throw Error("SEARCH_SCOPE_MISMATCH");
  const dispatch=new DurableDispatch(pool,journal,hash);
  const metadata={reservationId:ref.reservationId,pricingVersion:price,paramsHash:hash};
  const receipt={operationId:ref.operationId,attemptNo:ref.attemptNo,recordedAt:Date.now()};
  if(reportedMicrousd===null||!Number.isSafeInteger(reportedMicrousd)||reportedMicrousd<0){
    await journal.appendReceipt({...receipt,state:"UNCERTAIN",metadata});
    await dispatch.markUncertain(ref);
    return {status:"UNCERTAIN" as const};
  }
  const prior=await journal.getReceipt(ref.operationId,ref.attemptNo);
  if(prior?.state==="UNCERTAIN"){
    if(!lateResultHash)throw Error("LATE_SEARCH_EVIDENCE_REQUIRED");
    await journal.appendLateReceipt({...receipt,reservationId:ref.reservationId,pricingVersion:price,
      actualMicrousd:reportedMicrousd,accuracy,resultHash:lateResultHash});
  }else await journal.appendReceipt({...receipt,state:"CONFIRMED",
    metadata:{...metadata,accuracy,actualMicrousd:reportedMicrousd}});
  return {status:"SETTLED" as const,...await dispatch.settle(ref)};
}
