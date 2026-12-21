import {productionFeature} from "../config/production-feature.js";
import {nativeChatRequested} from "../queue/native-chat-transport.js";
import {documentOutputBytes,previewKind} from "../../shared/contracts/document-preview.js";
import {z} from "zod";
import {codec} from "../files/codec.js";
import {libraryEnabled} from "../artifacts/flags.js";
import {pdfPreviewBytes,pdfPreviewInputBytes} from "../../shared/contracts/pdf-preview.js";
import {verifyCsrfToken} from "../auth/session.js";
import {fail,jsonResponse,newRequestId,ok,requireSession} from "../http/handler.js";
import {successBody} from "../../shared/contracts/api.js";
import {netlifyPrivateObjects} from "./private-object-store.js";
import {UploadError,UploadService} from "./uploads.js";
import type {Runtime} from "../http/runtime.js";

const uuid=z.string().uuid();
/** Separate owner-pilot opt-in for verified short text sources only.
 * Private storage still has to be homologated and composed. */
export function chatFileSourcesEnabled(env:Record<string,string|undefined>=process.env){
  return !nativeChatRequested(env)&&env.AION_OWNER_CHAT_PILOT_ENABLED==="1"
    ?env.AION_CHAT_FILE_SOURCES_ENABLED==="1":productionFeature(env,"AION_CHAT_FILE_SOURCES_ENABLED");
}
export function uploadService(rt:Runtime,env:Record<string,string|undefined>=process.env){
  if(!productionFeature(env,"AION_PRIVATE_STORAGE_ENABLED")||!productionFeature(env,"AION_BLOBS_HOMOLOGATED")||!rt.authPool)return null;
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
function pdfPreviewEnabled(){
  return process.env.APP_ENV==="production"&&productionFeature(process.env,"AION_PDF_TEXT_PREVIEW_ENABLED")&&libraryEnabled();
}
async function readPreviewSource(file:{stream:ReadableStream<Uint8Array>;bytes:number;mime:string},expectedMime="application/pdf"){
  if(file.mime!==expectedMime||file.bytes<1||file.bytes>pdfPreviewInputBytes){
    await file.stream.cancel().catch(()=>undefined);
    throw new UploadError(file.mime!==expectedMime?415:413,file.mime!==expectedMime?"PDF_REQUIRED":"PDF_PREVIEW_INPUT_LIMIT");
  }
  const data=new Uint8Array(file.bytes),reader=file.stream.getReader();let offset=0;
  try{
    for(;;){
      const chunk=await reader.read();
      if(chunk.done)break;
      if(offset+chunk.value.length>data.length)throw Error("PDF_MANIFEST_LENGTH");
      data.set(chunk.value,offset);offset+=chunk.value.length;
    }
    if(offset!==data.length)throw Error("PDF_MANIFEST_LENGTH");
    return data;
  }catch{
    await reader.cancel().catch(()=>undefined);
    throw new UploadError(503,"PDF_PREVIEW_READ_UNAVAILABLE");
  }finally{reader.releaseLock();}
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
    if(path==="/api/v1/uploads"&&req.method==="GET")return ok({...service.policy,pdfTextPreview:pdfPreviewEnabled()},requestId);
    const document=path.match(/^\/api\/v1\/artifacts\/([^/]+)\/document-text-preview$/);
    if(document&&uuid.safeParse(document[1]).success&&req.method==="POST"){
      if(process.env.APP_ENV!=="production"||!productionFeature(process.env,"AION_DOCUMENT_TEXT_PREVIEW_ENABLED")||!libraryEnabled())
        throw new UploadError(503,"DOCUMENT_PREVIEW_DISABLED");
      const id=document[1]!;
      const file=await service.openAttachment(userId,id);
      const kind=previewKind(file.mime);
      if(!kind||(kind==="pdf"&&!pdfPreviewEnabled())){
        await file.stream.cancel().catch(()=>undefined);
        throw new UploadError(415,"DOCUMENT_PREVIEW_UNSUPPORTED");
      }
      const bytes=await readPreviewSource(file,file.mime);
      const result=await codec(kind,{bytes}).catch(()=>{throw new UploadError(422,"DOCUMENT_PARSE_FAILED");});
      if(result.kind!==kind||!result.text.trim()||result.text.includes(String.fromCharCode(0)))
        throw new UploadError(422,"DOCUMENT_TEXT_INVALID");
      if(Buffer.byteLength(result.text,"utf8")>documentOutputBytes)
        throw new UploadError(413,"DOCUMENT_TEXT_LIMIT");
      await service.confirmAccountAttachment(userId,id,file);
      return ok({kind,text:result.text,sha256:file.sha256},requestId,{"cache-control":"private, no-store"});
    }
    const preview=path.match(/^\/api\/v1\/artifacts\/([^/]+)\/pdf-text-preview$/);
    if(preview&&uuid.safeParse(preview[1]).success&&req.method==="POST"){
      if(!pdfPreviewEnabled())throw new UploadError(503,"PDF_PREVIEW_NOT_ENABLED");
      const id=preview[1]!;
      const file=await service.openAttachment(userId,id);
      const bytes=await readPreviewSource(file);
      let text:string;
      try{({text}=await codec("pdf",{bytes}));}catch{throw new UploadError(422,"PDF_PREVIEW_REJECTED");}
      const clean=text.trim();
      if(!clean||clean.includes("\0"))throw new UploadError(422,"PDF_NO_EXTRACTABLE_TEXT");
      if(Buffer.byteLength(clean,"utf8")>pdfPreviewBytes)throw new UploadError(413,"PDF_PREVIEW_OUTPUT_LIMIT");
      await service.confirmAccountAttachment(userId,id,file);
      return ok({text:clean,sha256:file.sha256},requestId,{"cache-control":"private, no-store"});
    }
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
