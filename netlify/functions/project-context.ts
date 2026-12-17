import {projectSurfaceEnabled} from "../../src/server/projects/capabilities.js";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {
  authorizeContextLink,ContextSharingError,listContextLinks,
  readSharedContext,revokeContextLink,
} from "../../src/server/projects/context-sharing.js";
import {ArtifactAccessError,openProjectArtifactContent,readProjectArtifactLink} from "../../src/server/projects/artifact-access.js";
import {readProjectJson} from "../../src/server/projects/project-json.js";

import {uploadService} from "../../src/server/storage/upload-http.js";

const uuid=z.string().uuid();
const grant=z.object({
  entityType:z.enum(["PROJECT","CONVERSATION","MEMORY"]),
  entityId:uuid,
}).strict();

type ServiceError=ContextSharingError|ArtifactAccessError;
const isServiceError=(e:unknown):e is ServiceError=>
  e instanceof ContextSharingError||e instanceof ArtifactAccessError;

export function createProjectContextHttp({enabled=()=>projectSurfaceEnabled("context"),authenticate=requireSession}={}){
  return safeHandler("/api/v1/projects/context",async req=>{
    const requestId=newRequestId();
    const denied=(status:number,code:string)=>fail(status,code,"project context request unavailable",status>=500,requestId);
    if(!enabled())return denied(404,"NOT_FOUND");
    const url=new URL(req.url);
    const links=/^\/api\/v1\/projects\/([^/]+)\/context-links(?:\/([^/]+))?$/.exec(url.pathname);
    const shared=/^\/api\/v1\/projects\/([^/]+)\/shared-context$/.exec(url.pathname);
    const artifact=/^\/api\/v1\/projects\/([^/]+)\/artifacts\/([^/]+)(?:\/(content))?$/.exec(url.pathname);
    const projectRaw=links?.[1]??shared?.[1]??artifact?.[1];
    const projectParsed=projectRaw?uuid.safeParse(projectRaw):null;
    if(!projectParsed?.success)return denied(404,"NOT_FOUND");
    const projectId=projectParsed.data;
    const method=links?(links[2]?(req.method==="DELETE"?"DELETE":null):(req.method==="GET"?"GET":req.method==="POST"?"POST":null))
      :(req.method==="GET"?"GET":null);
    if(!method)return denied(405,"METHOD_NOT_ALLOWED");
    const after=shared?url.searchParams.get("afterLinkId"):null;
    if(method==="GET"&&url.search&&(!shared||after===null||!uuid.safeParse(after).success||
      url.searchParams.getAll("afterLinkId").length!==1||[...url.searchParams.keys()].some(key=>key!=="afterLinkId")))
      return denied(400,"INVALID_QUERY");
    const auth=await authenticate(req,requestId);
    if("response" in auth)return auth.response;
    const {rt,principal,session}=auth.authed;
    if(!rt.authPool)return denied(503,"CONTEXT_UNAVAILABLE");
    const pool=rt.authPool,userId=principal.userId;
    if(method!=="GET"&&(req.headers.get("origin")!==url.origin||!rt.config.sessionSecret||
      !verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token"))))
      return denied(403,"CSRF_INVALID");
    try{
      if(artifact){
        const artifactParsed=uuid.safeParse(artifact[2]);
        if(!artifactParsed.success)return denied(404,"NOT_FOUND");
        if(artifact[3]){
          const content=await openProjectArtifactContent(pool,()=>uploadService(rt),userId,{projectId,artifactId:artifactParsed.data});
          return new Response(content.stream,{headers:{
            "content-type":content.mime,"content-disposition":'attachment; filename="aion-project-file'+content.extension+'"',
            "cache-control":"private, no-store","x-content-type-options":"nosniff",
          }});
        }
        return ok(await readProjectArtifactLink(pool,userId,{projectId,artifactId:artifactParsed.data}),requestId);
      }
      if(shared){
        return ok(await readSharedContext(pool,userId,{projectId,...(after?{afterLinkId:after}:{})}),requestId);
      }
      if(method==="GET"){
        return ok({projectId,items:await listContextLinks(pool,userId,{projectId})},requestId);
      }
      if(method==="POST"){
        let raw:unknown;
        try{raw=await readProjectJson(req);}catch(e){return e instanceof Error&&e.message==="BODY_LIMIT"?denied(413,"BODY_LIMIT"):denied(400,"INVALID_BODY");}
        const parsed=grant.safeParse(raw);if(!parsed.success)return denied(400,"INVALID_BODY");
        return ok(await authorizeContextLink(pool,userId,{projectId,...parsed.data}),requestId);
      }
      const linkParsed=uuid.safeParse(links![2]);
      if(!linkParsed.success)return denied(404,"NOT_FOUND");
      const removed=await revokeContextLink(pool,userId,{projectId,linkId:linkParsed.data});
      return removed?ok({revoked:true},requestId):denied(404,"LINK_NOT_FOUND");
    }catch(e){
      if(isServiceError(e))return denied(e.status,e.code);
      throw e;
    }
  });
}
export default createProjectContextHttp();
export const config:Config={path:["/api/v1/projects/:id/context-links","/api/v1/projects/:id/context-links/:linkId","/api/v1/projects/:id/shared-context","/api/v1/projects/:id/artifacts/:artifactId","/api/v1/projects/:id/artifacts/:artifactId/content"]};
