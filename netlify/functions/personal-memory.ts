import {productionFeature} from "../../src/server/config/production-feature.js";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {createHash} from "node:crypto";
import {scanSecrets} from "../../src/server/skills/native-contracts.js";
import {hasRecentReauth,verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {
  changePersonalMemory,confirmPersonalMemory,listPersonalMemories,
  PersonalMemoryError,proposePersonalMemory,readPersonalRecall,
} from "../../src/server/memory/personal-memory.js";
import {confirmSemanticConsolidation,consolidateConversation,ConsolidationError,listConsolidations} from "../../src/server/memory/consolidation.js";
import {RetrievalError,searchConversationHistory} from "../../src/server/chat/retrieval.js";
import {readProjectJson} from "../../src/server/projects/project-json.js";
import {exportPrivatePage,exportPrivateSnapshot,privateExportQuery} from "../../src/server/memory/private-export.js";
import {exportPrivateAttachment,privateAttachmentQuery} from "../../src/server/memory/private-attachment.js";
import {uploadService} from "../../src/server/storage/upload-http.js";
import {netlifyMemoryRevocations,type MemoryRevocationJournal} from "../../src/server/memory/revocation-journal.js";

const uuid=z.string().uuid();
const propose=z.object({
  category:z.enum(["PERSONAL","EXPERIENCE"]),
  type:z.enum(["PREFERENCE","FACT","DECISION","RESTRICTION","COMMITMENT","EXPERIENCE","HYPOTHESIS","PROCEDURE"]),
  content:z.string().trim().min(1).max(4000),
  sourceMessageId:uuid,
  sensitivity:z.enum(["NORMAL","SENSITIVE"]).optional(),
  canonicalKey:z.string().trim().min(1).max(200).optional(),
}).strict();
const version=z.object({memoryId:uuid,expectedVersion:z.number().int().min(1).max(2147483646)}).strict();
const correction=version.extend({content:z.string().trim().min(1).max(4000)});
const synthesis=z.object({conversationId:uuid,projectId:uuid.optional(),baseSummaryId:uuid,answerId:uuid,confirm:z.literal(true)}).strict();
const consolidate=z.object({conversationId:uuid,projectId:uuid.optional(),fromSeq:z.number().int().positive().max(2147483647).optional(),throughSeq:z.number().int().positive().max(2147483647).optional()}).strict();

type ServiceError=PersonalMemoryError|ConsolidationError|RetrievalError;
const isServiceError=(e:unknown):e is ServiceError=>
  e instanceof PersonalMemoryError||e instanceof ConsolidationError||e instanceof RetrievalError;

export function createPersonalMemoryHttp({enabled=()=>productionFeature(process.env,"AION_PERSONAL_MEMORY_ENABLED"),authenticate=requireSession,revocations}:{
  enabled?:()=>boolean;authenticate?:typeof requireSession;revocations?:()=>MemoryRevocationJournal
}={}){
  return safeHandler("/api/v1/memory",async req=>{
    const requestId=newRequestId();
    const denied=(status:number,code:string)=>fail(status,code,"personal memory request unavailable",status>=500,requestId);
    if(!enabled())return denied(404,"NOT_FOUND");
    const url=new URL(req.url);
    const action=/^\/api\/v1\/memory(?:\/(propose|confirm|correct|forget|consolidate|synthesis|search|export))?$/.exec(url.pathname)?.[1];
    if(url.pathname!=="/api/v1/memory"&&!action)return denied(404,"NOT_FOUND");
    const isPost=action!==undefined&&action!=="search";
    if(req.method!==(isPost?"POST":"GET"))return denied(405,"METHOD_NOT_ALLOWED");
    const auth=await authenticate(req,requestId);
    if("response" in auth)return auth.response;
    const {rt,principal,session}=auth.authed;
    if(!rt.authPool)return denied(503,"MEMORY_UNAVAILABLE");
    const pool=rt.authPool,userId=principal.userId;
    try{
      if(!action){
        if(url.search)return denied(400,"INVALID_QUERY");
        const [recall,items]=await Promise.all([
          readPersonalRecall(pool,userId),
          listPersonalMemories(pool,userId),
        ]);
        return ok({recall,items},requestId);
      }
      if(action==="search"){
        const query=url.searchParams.get("q")??"";
        const projectId=url.searchParams.get("projectId");
        if(projectId&&!uuid.safeParse(projectId).success)return denied(400,"INVALID_QUERY");
        const hits=await searchConversationHistory(pool,userId,{query,...(projectId?{projectId}:{})});
        return ok({hits},requestId);
      }
      if(req.headers.get("origin")!==url.origin||!rt.config.sessionSecret||
        !verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))
        return denied(403,"CSRF_INVALID");
      if(action==="export"){
        if(url.searchParams.get("scope")==="account"){
          if(!hasRecentReauth(session,Date.now()))return denied(403,"REAUTH_REQUIRED");
          if([...url.searchParams.keys()].some(k=>url.searchParams.getAll(k).length!==1))return denied(400,"INVALID_QUERY");
          if(url.searchParams.get("collection")==="attachment"){
            const input=privateAttachmentQuery.safeParse(Object.fromEntries(url.searchParams));
            if(!input.success)return denied(400,"INVALID_QUERY");
            try{
              const file=await exportPrivateAttachment(pool,uploadService(rt),userId,input.data);
              if(!file)return denied(404,"NOT_FOUND");
              const partial=file.offset!==0||file.length!==file.totalBytes;
              return new Response(Uint8Array.from(file.bytes),{status:partial?206:200,headers:{
                "content-type":"application/octet-stream",
                "content-disposition":'attachment; filename="aion-'+input.data.artifactId+'-v'+file.versionNo+'.bin"',
                "cache-control":"private, no-store","x-content-type-options":"nosniff",
                "content-length":String(file.length),"accept-ranges":"bytes",
                ...(partial?{"content-range":"bytes "+file.offset+"-"+(file.offset+file.length-1)+"/"+file.totalBytes}:{}),
                "x-artifact-version-id":file.versionId,"x-artifact-sha256":file.artifactSha256,
                "x-next-offset":file.nextOffset===null?"":String(file.nextOffset),
                "content-digest":"sha-256=:"+Buffer.from(file.sha256,"hex").toString("base64")+":"}});
            }catch(e){if(e instanceof Error&&e.message==="PRIVATE_ATTACHMENT_RANGE")return denied(416,e.message);
              if(e instanceof Error&&e.message==="PRIVATE_ATTACHMENT_UNAVAILABLE")return denied(409,e.message);
              throw e;}
          }
          if(url.searchParams.get("collection")==="snapshot"){
            const format=url.searchParams.get("format")??"json";
            if((format!=="json"&&format!=="jsonl")||[...url.searchParams.keys()].some(k=>!["scope","collection","format"].includes(k)))return denied(400,"INVALID_QUERY");
            let body:string;
            try{body=await exportPrivateSnapshot(pool,userId,format);}catch(e){if(e instanceof Error&&e.message==="PRIVATE_SNAPSHOT_LIMIT")return denied(413,e.message);throw e;}
            return new Response(body,{headers:{"content-type":format==="jsonl"?"application/x-ndjson; charset=utf-8":"application/json; charset=utf-8",
              "content-disposition":'attachment; filename="aion-account.'+format+'"',"cache-control":"private, no-store","x-content-type-options":"nosniff",
              "content-digest":"sha-256=:"+createHash("sha256").update(body,"utf8").digest("base64")+":"}});
          }
          const parsed=privateExportQuery.safeParse(Object.fromEntries(url.searchParams));
          if(!parsed.success||[...url.searchParams.keys()].some(k=>url.searchParams.getAll(k).length!==1))return denied(400,"INVALID_QUERY");
          const page=await exportPrivatePage(pool,userId,parsed.data);
          return new Response(page.body,{status:200,headers:{
            "content-type":parsed.data.format==="jsonl"?"application/x-ndjson; charset=utf-8":"application/json; charset=utf-8",
            "content-disposition":'attachment; filename="aion-private-'+parsed.data.collection+'.'+parsed.data.format+'"',
            "cache-control":"private, no-store","x-content-type-options":"nosniff",
            "content-digest":"sha-256=:"+createHash("sha256").update(page.body,"utf8").digest("base64")+":",
          }});
        }
        const format=url.searchParams.get("format")??"json";
        if((format!=="json"&&format!=="jsonl")||url.searchParams.getAll("format").length>1||
          [...url.searchParams.keys()].some(name=>name!=="format"))return denied(400,"INVALID_QUERY");
        if(!hasRecentReauth(session,Date.now()))return denied(403,"REAUTH_REQUIRED");
        // Use the existing owner-scoped recall projection, without raw sources.
        const windowSize=50;
        const rows=await readPersonalRecall(pool,userId,{limit:windowSize});
        const items=rows.flatMap(item=>scanSecrets({text:item.content}).totalFindings===0?[{
          id:item.id,category:item.category,type:item.type,content:item.content,version:item.version,
          confirmedAt:item.lastConfirmedAt?.toISOString()??null,
          source:{messageId:item.sourceId,version:item.sourceVersion},
        }]:[]);
        const manifest={schemaVersion:1,scope:"MAIN_PERSONAL_RECALL",maximumRecords:windowSize,
          archiveComplete:false,blockedBySecretScan:rows.length-items.length};
        const snapshot=format==="jsonl"
          ?[JSON.stringify({kind:"manifest",...manifest,count:items.length}),
            ...items.map(item=>JSON.stringify({kind:"memory",...item}))].join("\n")+"\n"
          :JSON.stringify({...manifest,items});
        if(Buffer.byteLength(snapshot,"utf8")>1_048_576)return denied(413,"EXPORT_LIMIT");
        return new Response(snapshot,{status:200,headers:{
          "content-type":format==="jsonl"?"application/x-ndjson; charset=utf-8":"application/json; charset=utf-8",
          "content-disposition":'attachment; filename="aion-memorias-pessoais.'+format+'"',
          "cache-control":"private, no-store",
          "x-content-type-options":"nosniff",
          "content-digest":"sha-256=:"+createHash("sha256").update(snapshot,"utf8").digest("base64")+":",
        }});
      }
      let raw:unknown;
      try{raw=await readProjectJson(req);}catch(e){return e instanceof Error&&e.message==="BODY_LIMIT"?denied(413,"BODY_LIMIT"):denied(400,"INVALID_BODY");}
      if(action==="propose"){
        const parsed=propose.safeParse(raw);if(!parsed.success)return denied(400,"INVALID_BODY");
        return ok(await proposePersonalMemory(pool,userId,parsed.data),requestId);
      }
      if(action==="synthesis"){
        if(!productionFeature(process.env,"AION_SEMANTIC_SUMMARY_CONFIRM_ENABLED"))return denied(404,"NOT_FOUND");
        const input=synthesis.safeParse(raw);if(!input.success)return denied(400,"INVALID_BODY");
        return ok(await confirmSemanticConsolidation(pool,userId,input.data),requestId);
      }
      if(action==="consolidate"){
        const parsed=consolidate.safeParse(raw);if(!parsed.success)return denied(400,"INVALID_BODY");
        const summary=await consolidateConversation(pool,userId,parsed.data);
        const all=await listConsolidations(pool,userId,parsed.data);
        return ok({summary,items:all},requestId);
      }
      const schema=action==="correct"?correction:version;
      const parsed=schema.safeParse(raw);if(!parsed.success)return denied(400,"INVALID_BODY");
      const result=action==="confirm"
        ?await confirmPersonalMemory(pool,userId,parsed.data)
        :await changePersonalMemory(pool,userId,parsed.data,action==="forget"?revocations?.():undefined);
      return result?ok(result,requestId):denied(409,"MEMORY_NOT_CONFIRMABLE");
    }catch(e){
      if(isServiceError(e))return denied(e.status,e.code);
      throw e;
    }
  });
}
export default createPersonalMemoryHttp({revocations:netlifyMemoryRevocations});
export const config:Config={path:["/api/v1/memory","/api/v1/memory/propose","/api/v1/memory/confirm","/api/v1/memory/correct","/api/v1/memory/forget","/api/v1/memory/consolidate","/api/v1/memory/synthesis","/api/v1/memory/search","/api/v1/memory/export"]};
