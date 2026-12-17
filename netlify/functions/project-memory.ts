import {projectSurfaceEnabled} from "../../src/server/projects/capabilities.js";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {changeProjectMemory,confirmProjectMemory,readProjectRecall} from "../../src/server/memory/project-recall.js";
import {projectRepository} from "../../src/server/projects/repository.js";
import {readProjectJson} from "../../src/server/projects/project-json.js";
import {netlifyMemoryRevocations,type MemoryRevocationJournal} from "../../src/server/memory/revocation-journal.js";

const ids=z.object({projectId:z.string().uuid(),memoryId:z.string().uuid().optional()});
const version=z.object({expectedVersion:z.number().int().min(1).max(2147483646)}).strict();
const correction=version.extend({content:z.string().trim().min(1).refine(s=>Buffer.byteLength(s,"utf8")<=4000&&!s.includes(String.fromCharCode(0)))});

export function createProjectMemoryHttp({enabled=()=>projectSurfaceEnabled("memory"),authenticate=requireSession,revocations}:{
  enabled?:()=>boolean;authenticate?:typeof requireSession;revocations?:()=>MemoryRevocationJournal
}={}){
  return safeHandler("/api/v1/projects/memory",async req=>{
    const requestId=newRequestId();
    const denied=(status:number,code:string)=>fail(status,code,"project memory request unavailable",status>=500,requestId);
    const url=new URL(req.url);
    const match=/^\/api\/v1\/projects\/([^/]+)\/memory(?:\/([^/]+)\/(confirm|correct|forget))?$/.exec(url.pathname);
    const parsed=ids.safeParse({projectId:match?.[1],memoryId:match?.[2]});
    if(!enabled()||!parsed.success)return denied(404,"NOT_FOUND");
    const {projectId,memoryId}=parsed.data;
    if(req.method!==(memoryId?"POST":"GET"))return denied(405,"METHOD_NOT_ALLOWED");
    if(url.search)return denied(400,"INVALID_QUERY");
    const auth=await authenticate(req,requestId);
    if("response" in auth)return auth.response;
    const {rt,principal,session}=auth.authed;
    if(!rt.authPool)return denied(503,"MEMORY_STORAGE_UNAVAILABLE");
    if(memoryId&&(req.headers.get("origin")!==url.origin||!rt.config.sessionSecret||
      !verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token"))))
      return denied(403,"CSRF_INVALID");
    const project=await projectRepository(rt.authPool,principal.userId).get(projectId);
    if(project?.status!=="ACTIVE")return denied(404,"NOT_FOUND");
    if(!memoryId)return ok({projectId,items:await readProjectRecall(rt.authPool,principal.userId,{projectId})},requestId);
    let raw:unknown;
    try{raw=await readProjectJson(req);}catch(e){return e instanceof Error&&e.message==="BODY_LIMIT"?denied(413,"BODY_LIMIT"):denied(400,"INVALID_BODY");}
    const action=match?.[3];
    const v=(action==="correct"?correction:version).safeParse(raw);
    if(!v.success)return denied(400,"INVALID_BODY");
    const input={projectId,memoryId,...v.data};
    const result=action==="confirm"?await confirmProjectMemory(rt.authPool,principal.userId,input):await changeProjectMemory(rt.authPool,principal.userId,input,action==="forget"?revocations?.():undefined);
    return result?ok(result,requestId):denied(409,"MEMORY_NOT_CONFIRMABLE");
  });
}
export default createProjectMemoryHttp({revocations:netlifyMemoryRevocations});
export const config:Config={path:["/api/v1/projects/:id/memory","/api/v1/projects/:id/memory/:memoryId/confirm","/api/v1/projects/:id/memory/:memoryId/correct","/api/v1/projects/:id/memory/:memoryId/forget"]};
