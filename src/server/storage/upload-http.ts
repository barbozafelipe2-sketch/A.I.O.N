import {z} from "zod";
import {verifyCsrfToken} from "../auth/session.js";
import {fail,jsonResponse,newRequestId,ok,requireSession} from "../http/handler.js";
import {successBody} from "../../shared/contracts/api.js";
import {netlifyPrivateObjects} from "./private-object-store.js";
import {UploadError,UploadService} from "./uploads.js";
import type {Runtime} from "../http/runtime.js";

const uuid=z.string().uuid();
export function uploadService(rt:Runtime,env:Record<string,string|undefined>=process.env){
  if(env.AION_PRIVATE_STORAGE_ENABLED!=="1"||env.AION_BLOBS_HOMOLOGATED!=="1"||!rt.authPool)return null;
  const n=(key:string)=>{const value=env[key];if(!value||!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value))||Number(value)<=0)throw Error("UPLOAD_POLICY_REQUIRED");return Number(value);};
  const policy={partBytes:n("AION_UPLOAD_PART_BYTES"),maxUploadBytes:n("AION_UPLOAD_MAX_BYTES"),ownerQuotaBytes:n("AION_STORAGE_QUOTA_BYTES"),ttlSeconds:n("AION_UPLOAD_TTL_SECONDS")};
  return new UploadService(rt.authPool,netlifyPrivateObjects(policy.partBytes),policy);
}
async function bounded(req:Request,max:number,exact?:number){
  const reader=req.body?.getReader();if(!reader)throw new UploadError(400,"BODY_REQUIRED");
  const chunks:Uint8Array[]=[];let size=0;
  try{for(;;){const next=await reader.read();if(next.done)break;size+=next.value.byteLength;
    if(size>max||(exact!==undefined&&size>exact)){await reader.cancel().catch(()=>undefined);throw new UploadError(413,"BODY_LIMIT");}chunks.push(next.value);}}
  finally{reader.releaseLock();}
  if(exact!==undefined&&size!==exact)throw new UploadError(400,"LENGTH_MISMATCH");
  const bytes=new Uint8Array(size);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.byteLength;}return bytes;
}
export async function uploadHttp(req:Request){
  const requestId=newRequestId(),auth=await requireSession(req,requestId);
  if("response" in auth)return auth.response;
  const {rt,principal,session}=auth.authed,userId=principal.userId;
  if(req.method!=="GET"&&!verifyCsrfToken(rt.config.sessionSecret??"",session.id,req.headers.get("x-csrf-token")))return fail(403,"CSRF_INVALID","invalid CSRF token",false,requestId);
  const service=uploadService(rt);
  if(!service)return fail(503,"PRIVATE_STORAGE_PENDING","private storage not homologated",true,requestId);
  const path=new URL(req.url).pathname;
  try{
    if(path==="/api/v1/uploads"&&req.method==="POST"){
      if(req.headers.get("content-type")?.split(";")[0]!=="application/json")throw new UploadError(415,"EXPECTED_JSON");
      let body:unknown;try{body=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(await bounded(req,8192)));}catch(e){if(e instanceof UploadError)throw e;throw new UploadError(400,"INVALID_UPLOAD");}
      return jsonResponse(201,successBody(await service.create(userId,body),requestId));
    }
    if(path==="/api/v1/uploads"&&req.method==="GET")return ok(service.policy,requestId);
    const artifact=path.match(/^\/api\/v1\/artifacts\/([^/]+)\/content$/);
    if(artifact&&uuid.safeParse(artifact[1]).success&&req.method==="GET"){
      try{
        const content=await service.openText(userId,artifact[1]!);
        return new Response(content.stream,{headers:{"content-type":"text/plain; charset=utf-8","content-disposition":"attachment; filename=\"aion-content.txt\"",
          "cache-control":"private, no-store","x-content-type-options":"nosniff","content-length":String(content.bytes),"x-content-sha256":content.sha256!}});
      }catch(e){
        if(!(e instanceof UploadError)||e.code!=="CONTENT_NOT_FOUND")throw e;
        const file=await service.openAttachment(userId,artifact[1]!);
        return new Response(file.stream,{headers:{"content-type":file.mime,"content-disposition":"attachment",
          "cache-control":"private, no-store","x-content-type-options":"nosniff","content-length":String(file.bytes),"x-content-sha256":file.sha256}});
      }
    }
    const match=path.match(/^\/api\/v1\/uploads\/([^/]+)(?:\/(complete|parts\/(\d+)))?$/);
    if(!match||!uuid.safeParse(match[1]).success)return fail(404,"NOT_FOUND","route not found",false,requestId);
    const id=match[1]!;
    if(!match[2]&&req.method==="GET")return ok(await service.status(userId,id),requestId);
    if(!match[2]&&req.method==="DELETE")return ok(await service.cancel(userId,id),requestId);
    if(match[2]==="complete"&&req.method==="POST")return ok(await service.complete(userId,id),requestId);
    if(match[3]&&req.method==="PUT"){
      const raw=req.headers.get("content-length"),sha=req.headers.get("x-content-sha256");
      if(!raw||!/^\d+$/.test(raw)||!sha)throw new UploadError(400,"PART_HEADERS_REQUIRED");
      const size=Number(raw);
      if(!Number.isSafeInteger(size)||size<1||size>service.policy.partBytes)throw new UploadError(413,"PART_LIMIT");
      return ok(await service.put(userId,id,Number(match[3]),await bounded(req,service.policy.partBytes,size),sha),requestId);
    }
    return fail(405,"METHOD_NOT_ALLOWED","unsupported method",false,requestId);
  }catch(e){if(e instanceof UploadError)return fail(e.status,e.code,e.code,e.status>=500,requestId);throw e;}
}
