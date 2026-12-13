import {readProjectJson} from "../../src/server/projects/project-json.js";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {createProjectInput,listProjectInput,patchProjectInput,projectRepository} from "../../src/server/projects/repository.js";

const base="/api/v1/projects";
export function createProjectsHttp({enabled=()=>process.env.AION_PROJECTS_ENABLED==="1",authenticate=requireSession}={}){
  return safeHandler(base,async req=>{
    const requestId=newRequestId();
    const response=(status:number,code:string)=>fail(status,code,code==="NOT_FOUND"?"project not found":"project request unavailable",status>=500,requestId);
    const url=new URL(req.url);
    const id=url.pathname.startsWith(base+"/")?url.pathname.slice(base.length+1):null;
    if(!enabled()||(url.pathname!==base&&!z.string().uuid().safeParse(id).success))return response(404,"NOT_FOUND");
    const auth=await authenticate(req,requestId);
    if("response" in auth)return auth.response;
    const {rt,principal,session}=auth.authed;
    if(!rt.authPool)return response(503,"PROJECT_STORAGE_UNAVAILABLE");
    const repo=projectRepository(rt.authPool,principal.userId);
    if(req.method==="GET"){
      if(id){
        if(url.search)return response(400,"INVALID_PAGE");
        const project=await repo.get(id);
        return project?ok(project,requestId):response(404,"NOT_FOUND");
      }
      const keys=[...url.searchParams.keys()];
      const limit=url.searchParams.get("limit");
      if(new Set(keys).size!==keys.length||keys.some(k=>!["status","cursor","limit"].includes(k))||url.search.length>220||
        (limit!==null&&!/^\d{1,3}$/.test(limit)))return response(400,"INVALID_PAGE");
      const q=listProjectInput.safeParse({status:url.searchParams.get("status")??undefined,
        afterSlug:url.searchParams.get("cursor")??undefined,limit:limit===null?undefined:Number(limit)});
      if(!q.success)return response(400,"INVALID_PAGE");
      return ok(await repo.list(q.data),requestId);
    }
    if((id===null&&req.method!=="POST")||(id!==null&&req.method!=="PATCH"))return response(405,"METHOD_NOT_ALLOWED");
    if(url.search||req.headers.get("origin")!==url.origin||!rt.config.sessionSecret||
      !verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))return response(403,"CSRF_INVALID");
    let inflated:unknown;
    try{inflated=await readProjectJson(req);}catch(e){return e instanceof Error&&e.message==="BODY_LIMIT"?response(413,"BODY_LIMIT"):response(400,"INVALID_BODY");}
    if(id===null){
      const parsed=createProjectInput.safeParse(inflated);
      if(!parsed.success)return response(400,"INVALID_BODY");
      const project=await repo.create(parsed.data);
      return project?ok(project,requestId):response(409,"SLUG_IN_USE");
    }
    const parsed=patchProjectInput.safeParse(inflated);
    if(!parsed.success)return response(400,"INVALID_BODY");
    const result=await repo.patch(id,parsed.data);
    return result.kind==="UPDATED"?ok(result.project,requestId):
      result.kind==="STALE"?response(409,"VERSION_CHANGED"):response(404,"NOT_FOUND");
  });
}
export default createProjectsHttp();
export const config:Config={path:["/api/v1/projects","/api/v1/projects/:id"]};
