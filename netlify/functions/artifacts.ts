import {documentMissionEnabled} from "../../src/server/chat/document-mission.js";
import { artifactFeatureEnabled,artifactLibraryReadRoute,exportEnabled,libraryReadEnabled,localStructuredArtifact,manualArtifactRoute } from "../../src/server/artifacts/flags.js";
import { listDocumentMissions,chatExport,exportKind } from "../../src/server/artifacts/chat-export.js";
import type { Config } from "@netlify/functions";
import { z } from "zod";
import { fail, newRequestId, ok, requireSession, safeHandler } from "../../src/server/http/handler.js";
import { verifyCsrfToken,hasRecentReauth } from "../../src/server/auth/session.js";
import { produce, readOwnedPrivate, readPrivate, submission } from "../../src/server/artifacts/delivery.js";
import { approvedJob } from "../../src/server/artifacts/approved-job.js";
import { listArtifacts, previewArtifact } from "../../src/server/artifacts/library.js";
import { uploadService } from "../../src/server/storage/upload-http.js";

async function readBounded(req:Request,max=5_700_000){
  const reader=req.body?.getReader();
  if(!reader||Number(req.headers.get("content-length"))>max)throw Error("INVALID_BODY");
  const chunks:Uint8Array[]=[];
  let total=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      total+=value.length;
      if(total>max)throw Error("INVALID_BODY");
      chunks.push(value);
    }
    return submission.parse(JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(Buffer.concat(chunks))));
  }finally{await reader.cancel();}
}
async function readJsonBounded(req:Request,max:number){
  const reader=req.body?.getReader();
  if(!reader||Number(req.headers.get("content-length"))>max)throw Error("INVALID_BODY");
  const chunks:Uint8Array[]=[];
  let total=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      total+=value.length;
      if(total>max)throw Error("INVALID_BODY");
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(Buffer.concat(chunks))) as unknown;
  }finally{await reader.cancel();}
}
export default safeHandler("/api/v1/artifacts",async req=>{
  const requestId=newRequestId();
  const deny=(status:number,code:string)=>fail(status,code,"Artifact unavailable",status>=500,requestId);
  const path=new URL(req.url).pathname;
  const full=artifactFeatureEnabled();
  const missionList=req.method==="GET"&&path==="/api/v1/artifacts/document-missions";
  const receiptRead=req.method==="GET"&&/^\/api\/v1\/artifacts\/chat\/[a-f0-9-]{36}\/pdf$/i.test(path)&&documentMissionEnabled();
  if(!full&&!missionList&&!receiptRead&&!(libraryReadEnabled()&&(artifactLibraryReadRoute(req.method,path)||manualArtifactRoute(req.method,path))))return deny(503,"CAPABILITY_UNAVAILABLE");
  const auth=await requireSession(req,requestId);
  if("response" in auth)return auth.response;
  const {principal,rt,session}=auth.authed;
  if(!rt.authPool)return deny(503,"STORAGE_UNAVAILABLE");
  const headers={"cache-control":"private, no-store","x-content-type-options":"nosniff","content-security-policy":"default-src 'none'; sandbox"};
  if(missionList)return ok(documentMissionEnabled()?await listDocumentMissions(rt.authPool,principal.userId):[],requestId,headers);
  const chat=/^\/api\/v1\/artifacts\/chat\/([^/]+)\/([^/]+)$/.exec(path);
  if(chat){
    if(!exportEnabled()&&!receiptRead)return deny(503,"EXPORT_DISABLED");
    if(req.method!=="POST"&&req.method!=="GET")return deny(405,"METHOD_NOT_ALLOWED");
    const message=z.string().uuid().toLowerCase().safeParse(chat[1]);
    const format=exportKind.safeParse(chat[2]);
    if(!message.success||!format.success)return deny(400,"INVALID_EXPORT");
    if(req.method==="POST"&&(!rt.config.sessionSecret||
      !verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token"))))
      return deny(403,"CSRF_INVALID");
    const scope=new URL(req.url).searchParams.getAll("projectId");
    if(receiptRead&&!exportEnabled()&&scope.length)return deny(503,"EXPORT_DISABLED");
    const project=z.string().uuid().toLowerCase().safeParse(scope[0]);
    if(scope.length>1||(scope.length===1&&!project.success))return deny(400,"INVALID_PROJECT");
    const state=await chatExport(rt.authPool,principal.userId,message.data,format.data,req.method==="POST",project.data??null);
    return state?ok(state,requestId,headers):deny(404,"NOT_FOUND");
  }
  if(req.method==="GET"&&path==="/api/v1/artifacts"){
    const query=new URL(req.url).searchParams;
    const projectRaw=query.get("projectId");
    let projectId:string|null=null;
    if(projectRaw!==null&&projectRaw!=="account"){
      const parsed=z.string().uuid().toLowerCase().safeParse(projectRaw);
      if(!parsed.success)return deny(400,"INVALID_PROJECT");
      projectId=parsed.data;
    }
    const limitRaw=query.get("limit");
    const limit=limitRaw===null?undefined:Number(limitRaw);
    if(limit!==undefined&&(!Number.isSafeInteger(limit)||limit<1||limit>100))return deny(400,"INVALID_LIMIT");
    try{
      const page=await listArtifacts(rt.authPool,principal.userId,{
        projectId,
        ...(query.get("cursor")?{cursor:query.get("cursor")!}:{}),
        ...(limit!==undefined?{limit}:{}),
      });
      return ok(page,requestId,headers);
    }catch(error){
      const code=error instanceof Error?error.message:"";
      if(code==="LIBRARY_CURSOR_INVALID"||code==="LIBRARY_PROJECT_INVALID"||code==="LIBRARY_LIMIT_INVALID")return deny(400,code);
      throw error;
    }
  }
  if(req.method==="POST"&&path==="/api/v1/artifacts"){
    if(!rt.config.sessionSecret||!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))
      return deny(403,"CSRF_INVALID");
    if(req.headers.get("content-type")?.split(";")[0]?.trim()!=="application/json")return deny(415,"JSON_REQUIRED");
    const input=await readBounded(req,full?undefined:128*1024).catch(()=>null);
    if(!input)return deny(400,"INVALID_BODY");
    if(!full&&!localStructuredArtifact(input))return deny(503,"CAPABILITY_UNAVAILABLE");
    try{return ok(await produce(rt.authPool,principal.userId,input),requestId,headers);}
    catch(error){
      const code=error instanceof Error?error.message:"";
      if(code==="TASK_UNAVAILABLE")return deny(404,"NOT_FOUND");
      if(code==="CONFLICT")return deny(409,"ARTIFACT_CONFLICT");
      if(["INVALID_OUTPUT","INVALID_UPLOAD","INVALID_MANIFEST","FILE_REJECTED","FILE_LIMIT"].includes(code)||error instanceof z.ZodError)
        return deny(422,"INVALID_ARTIFACT");
      return deny(503,"PRODUCTION_INCOMPLETE");
    }
  }
  if(req.method==="POST"&&path==="/api/v1/artifacts/jobs"){
    if(!rt.config.sessionSecret||!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))
      return deny(403,"CSRF_INVALID");
    if(req.headers.get("content-type")?.split(";")[0]?.trim()!=="application/json")return deny(415,"JSON_REQUIRED");
    const input=await readJsonBounded(req,65_536).catch(()=>null);
    if(input===null)return deny(400,"INVALID_BODY");
    try{
      if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
      const result=await approvedJob(rt,principal.userId,session.id,input,req.signal);
      if(result.kind==="image")return new Response(Uint8Array.from(result.bytes),{headers:{...headers,
        "content-type":"application/octet-stream","content-length":String(result.bytes.length)}});
      return ok(result.value,requestId,headers);
    }catch(error){
      const code=error instanceof Error?error.message:"";
      if(error instanceof z.ZodError)return deny(400,"INVALID_JOB");
      if(code==="CAPABILITY_OWNER_MISMATCH"||code==="CAPABILITY_DENIED")return deny(403,code);
      if(code==="IMAGE_DISABLED"||code==="DRIVE_DISABLED"||code==="RUNNER_DISABLED")return deny(503,code);
      if(code==="RESULT_PENDING"||code==="INSUFFICIENT_BUDGET"||code==="CONSENT_INVALID"||code==="DEADLINE_OR_CANCELLED"||code==="RECONNECT")return deny(409,code);
      throw error;
    }
  }
  const match=/^\/api\/v1\/artifacts\/([^/]+)(?:\/(download|text|preview))?$/.exec(path);
  const id=z.string().uuid().toLowerCase().safeParse(match?.[1]);
  if(req.method!=="GET"||!id.success)return deny(404,"NOT_FOUND");
  const query=new URL(req.url).searchParams,scopes=query.getAll("projectId");
  if(scopes.length>1||[...query.keys()].some(k=>k!=="projectId")||scopes.length===1&&!z.string().uuid().safeParse(scopes[0]).success)
    return deny(400,"INVALID_PROJECT");
  const projectId=scopes[0]?.toLowerCase()??null;
  if(match?.[2]==="preview"){
    const uploads=uploadService(rt);
    const preview=await previewArtifact(rt.authPool,principal.userId,id.data,
      {projectId,...(uploads?{textReader:{readRange:(userId,artifactId,offset,length,sourceHash,scope)=>uploads.readLibraryTextRange(userId,artifactId,offset,length,sourceHash,scope)}}:{})});
    return preview?ok(preview,requestId,headers):deny(404,"NOT_FOUND");
  }
  const file=projectId?await readPrivate(rt.authPool,principal.userId,id.data,projectId):await readOwnedPrivate(rt.authPool,principal.userId,id.data);
  if(!file)return deny(404,"NOT_FOUND");
  if(match?.[2]==="download"){
    return new Response(Uint8Array.from(file.bytes),{headers:{...headers,
      "content-type":file.entry.mime,"content-length":String(file.bytes.length),
      "content-disposition":"attachment; filename*=UTF-8''"+encodeURIComponent(file.entry.name).replace(/['()*]/g,c=>"%"+c.charCodeAt(0).toString(16)),
    }});
  }
  return ok(match?.[2]==="text"?{entry:file.entry,text:file.text}:file.entry,requestId,headers);
});
export const config:Config={path:["/api/v1/artifacts/chat/:message/:format","/api/v1/artifacts","/api/v1/artifacts/jobs","/api/v1/artifacts/:id","/api/v1/artifacts/:id/download","/api/v1/artifacts/:id/text","/api/v1/artifacts/:id/preview"]};
