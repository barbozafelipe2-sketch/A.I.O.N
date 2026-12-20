import {randomUUID} from "node:crypto";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {mainCommitChatPath,mainCommitProposal} from "../../src/shared/contracts/github-main-chat.js";
import {lookupOwner} from "../../src/server/auth/identity.js";
import {hasRecentReauth,verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {readProjectJson} from "../../src/server/projects/project-json.js";
import {githubLinkConfig,linkedGitHub} from "../../src/server/integrations/github/linked-account.js";
import {describeMainCommit} from "../../src/server/integrations/github/direct-main-commit.js";

const route="GITHUB_MAIN_CHAT_V1", headers={"cache-control":"private, no-store","referrer-policy":"no-referrer"};
const uuid=z.string().uuid();
const commands=z.discriminatedUnion("action",[
  z.object({action:z.literal("review"),proposal:mainCommitProposal}).strict(),
  z.object({action:z.literal("commit"),proposal:mainCommitProposal,operation:uuid}).strict(),
  z.object({action:z.literal("status"),proposal:mainCommitProposal,operation:uuid}).strict(),
]);
const marker=z.object({state:z.enum(["REVIEW","DISPATCHING","COMMITTED","UNCERTAIN"]),
  grant:uuid,session:uuid,sha:z.string().regex(/^[a-f0-9]{40}$/).optional()}).strict();
const known=new Set(["GITHUB_RECONNECT","GITHUB_NOT_AUTHORIZED","GITHUB_RESULT_LIMIT","GITHUB_FILE_BLOCKED",
  "GITHUB_NOT_TEXT","GITHUB_MAIN_MOVED","GITHUB_CONTENTS_WRITE_REQUIRED"]);
export default safeHandler(mainCommitChatPath,async req=>{
  const rid=newRequestId(),auth=await requireSession(req,rid);
  if("response" in auth)return auth.response;
  const deny=(status:number,code:string)=>fail(status,code,"Não foi possível concluir o commit do GitHub.",false,rid);
  const {rt,principal,session}=auth.authed,{config,authPool:pool}=rt,user=principal.userId;
  if(!pool||!config.sessionSecret||!config.ownerGoogleSub||!await lookupOwner(pool,user,config.ownerGoogleSub))return deny(403,"OWNER_ONLY");
  if(req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  if(new URL(req.url).search||req.headers.get("origin")!==config.appOrigin||
    !verifyCsrfToken(config.sessionSecret,session.id,req.headers.get("x-csrf-token")))return deny(403,"CSRF_INVALID");
  if(config.appEnv!=="production")return deny(403,"GITHUB_WRITE_NOT_PRODUCTION");
  const c=githubLinkConfig(config.appOrigin,config.oauthEncryptionKeys);
  if(!c)return deny(503,"GITHUB_NOT_CONFIGURED");
  let raw:unknown;
  try{raw=await readProjectJson(req,150000);}catch{return deny(400,"INVALID_COMMIT");}
  const parsed=commands.safeParse(raw);if(!parsed.success)return deny(400,"INVALID_COMMIT");
  const cmd=parsed.data;
  const link=linkedGitHub(pool,user,session.id,config.sessionSecret,c);
  const get=async(operation:string)=>{
    const {rows:[row]}=await pool.query<{payload_hash:string;response_ref:string|null}>(
      "SELECT payload_hash,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND expires_at>clock_timestamp()",
      [user,route,operation]);
    if(!row?.response_ref)return null;
    const data=marker.safeParse(JSON.parse(row.response_ref));
    return data.success&&data.data.session===session.id?{row,value:data.data}:null;
  };
  const show=(value:z.infer<typeof marker>)=>ok({state:value.state==="DISPATCHING"?"UNCERTAIN":value.state,sha:value.sha},rid,headers);
  try{
    const operation=cmd.action==="review"?randomUUID():cmd.operation;
    const request={...cmd.proposal,operation};
    const scope={repository:request.repository,allowedFiles:new Set(request.edits.map(x=>x.path))};
    const binding=describeMainCommit(request,scope);
    if(!binding)return deny(400,"INVALID_COMMIT");
    if(cmd.action==="status"){
      const saved=await get(operation);
      if(!saved||saved.row.payload_hash!==binding.intentHash)return deny(404,"GITHUB_REVIEW_NOT_FOUND");
      if(saved.value.state!=="DISPATCHING"&&saved.value.state!=="UNCERTAIN")return show(saved.value);
      const sha=await link.confirmMain(request,scope,saved.value.grant).catch(()=>null);
      if(!sha)return show((await get(operation))?.value??saved.value);
      const confirmed={...saved.value,state:"COMMITTED",sha} as const;
      const updated=await pool.query(
        "UPDATE api_idempotency SET response_ref=$5,status='CONFIRMED' WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND payload_hash=$4 AND response_ref=$6 AND expires_at>clock_timestamp() RETURNING request_id",
        [user,route,operation,binding.intentHash,JSON.stringify(confirmed),saved.row.response_ref]);
      if(updated.rows.length===1)return show(confirmed);
      return show((await get(operation))?.value??saved.value);
    }
    if(cmd.action==="review"){
      const reviewed=await link.reviewMain(request);
      const entry={state:"REVIEW",grant:reviewed.grantId,session:session.id} as const;
      await pool.query("INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,response_ref,status,expires_at) VALUES($1,$2,$3,$4,$5,'PENDING',clock_timestamp()+interval '15 minutes')",
        [user,route,operation,binding.intentHash,JSON.stringify(entry)]);
      return ok({operation,files:reviewed.files,state:"REVIEW"},rid,headers);
    }
    if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
    const saved=await get(operation);
    if(!saved||saved.row.payload_hash!==binding.intentHash)return deny(409,"GITHUB_REVIEW_MISMATCH");
    if(saved.value.state!=="REVIEW")return show(saved.value);
    const dispatched={...saved.value,state:"DISPATCHING"} as const;
    const result=await link.commitMain(request,scope,async approval=>{
      if(approval.intentHash!==binding.intentHash||approval.grantId!==saved.value.grant)return false;
      const q=await pool.query(
        "UPDATE api_idempotency SET response_ref=$6,expires_at=clock_timestamp()+interval '7 days' WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND payload_hash=$4 AND response_ref=$5 AND status='PENDING' AND expires_at>clock_timestamp() RETURNING request_id",
        [user,route,operation,binding.intentHash,saved.row.response_ref,JSON.stringify(dispatched)]);
      return q.rows.length===1;
    });
    if(result.state==="NOT_DISPATCHED"){
      const current=await get(operation);
      if(current&&current.value.state!=="REVIEW")return show(current.value);
      return deny(403,result.reason);
    }
    const final={...saved.value,state:result.state,...(result.state==="COMMITTED"?{sha:result.sha}:{})};
    const updated=await pool.query("UPDATE api_idempotency SET response_ref=$5,status='CONFIRMED' WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND response_ref=$4 RETURNING request_id",
      [user,route,operation,JSON.stringify(dispatched),JSON.stringify(final)]);
    return show(updated.rows.length===1?final:(await get(operation))?.value??final);
  }catch(e){
    const code=e instanceof Error&&known.has(e.message)?e.message:"GITHUB_WRITE_UNAVAILABLE";
    return deny(code==="GITHUB_MAIN_MOVED"?409:code==="GITHUB_WRITE_UNAVAILABLE"?503:422,code);
  }
});
export const config:Config={path:mainCommitChatPath};
