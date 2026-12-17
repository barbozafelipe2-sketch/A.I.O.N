import {projectSurfaceEnabled} from "../../src/server/projects/capabilities.js";
import {createHmac,timingSafeEqual} from "node:crypto";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";

const uuid=z.string().uuid();
type Row={id:string|null;seq:number|null;role:"USER"|"ASSISTANT"|null;text:string|null;createdAt:Date|null;version:number|null;bodyKind:"INLINE"|"PRIVATE_TEXT"|"SEGMENTS"|null;generationId:string|null};
export function createProjectHistoryHttp({enabled=()=>projectSurfaceEnabled("history"),authenticate=requireSession}={}){
  return safeHandler("/api/v1/projects/chat/history",async req=>{
    const requestId=newRequestId();
    const denied=(status:number,code:string)=>fail(status,code,"project chat history unavailable",status>=500,requestId);
    const url=new URL(req.url);
    const match=/^\/api\/v1\/projects\/([^/]+)\/chat\/history$/.exec(url.pathname);
    const parsed=uuid.safeParse(match?.[1]);
    if(!enabled()||!parsed.success)return denied(404,"NOT_FOUND");
    if(req.method!=="GET")return denied(405,"METHOD_NOT_ALLOWED");
    const auth=await authenticate(req,requestId);
    if("response" in auth)return auth.response;
    const {rt,principal}=auth.authed;
    if(!rt.authPool||!rt.config.sessionSecret)return denied(503,"HISTORY_STORAGE_UNAVAILABLE");
    const params=url.searchParams;
    const userId=principal.userId,projectId=parsed.data.toLowerCase();
    const reference=params.get("message");
    if(reference!==null){
      if(params.size!==1||!uuid.safeParse(reference).success)return denied(400,"INVALID_MESSAGE_REFERENCE");
      const {rows:[item]}=await rt.authPool.query<{id:string;version:number;bodyKind:string;generationId:string|null}>(`
        SELECT m.id,m.version,m.generation_id AS "generationId",
          CASE WHEN m.content_ref IS NOT NULL THEN 'PRIVATE_TEXT' WHEN m.generation_id IS NOT NULL THEN 'SEGMENTS'
            WHEN octet_length(m.content_text)>4096 THEN 'PRIVATE_TEXT' WHEN m.content_text IS NOT NULL THEN 'INLINE' END AS "bodyKind"
        FROM projects p JOIN users u ON u.id=p.user_id AND u.status='ACTIVE'
        JOIN conversations c ON c.user_id=p.user_id AND c.kind='MAIN'
        JOIN messages m ON m.user_id=p.user_id AND m.conversation_id=c.id AND m.project_id=p.id
        WHERE p.user_id=$1 AND p.id=$2 AND p.status='ACTIVE' AND m.id=$3
          AND ((m.role='USER' AND m.status='RECEIVED') OR (m.role='ASSISTANT' AND m.status='COMPLETE'))
      `,[userId,projectId,reference]);
      return item?.bodyKind?ok({projectId,item},requestId,{"cache-control":"private, no-store"}):denied(404,"NOT_FOUND");
    }
    const extended=params.get("references")==="1";
    const limitParam=params.get("limit")??"25",limit=Number(limitParam),cursor=params.get("cursor");
    if(!/^[1-9][0-9]?$/.test(limitParam)||limit>50||params.getAll("limit").length>1||params.getAll("cursor").length>1||
      params.getAll("references").length>1||(params.has("references")&&!extended)||
      [...params.keys()].some(k=>k!=="limit"&&k!=="cursor"&&k!=="references")||(cursor!==null&&!/^[A-Za-z0-9_-]{48}$/.test(cursor)))
      return denied(400,"INVALID_PAGE");
    const key=createHmac("sha256",rt.config.sessionSecret).update("aion:project-chat-history:v1").digest();
    const tag=(seq:number)=>createHmac("sha256",key).update(JSON.stringify(extended?[userId,projectId,seq,"references"]:[userId,projectId,seq])).digest();
    let before:number|null=null;
    if(cursor!==null){
      const data=Buffer.from(cursor,"base64url");
      before=data.readUInt32BE(0);
      if(before<1||before>2_147_483_647||!timingSafeEqual(data.subarray(4),tag(before)))
        return denied(400,"INVALID_CURSOR");
    }
    // Recheck account and project lifecycle in the same snapshot as history.
    // A session resolved just before revocation does not make a cursor self-authorizing.
    const {rows}=await rt.authPool.query<Row>(`
      SELECT m.id,m.seq,m.role,m.content_text AS text,m.created_at AS "createdAt",m.version,m."bodyKind",m."generationId"
      FROM projects p JOIN users u ON u.id=p.user_id AND u.status='ACTIVE'
      LEFT JOIN conversations c ON c.user_id=p.user_id AND c.kind='MAIN'
      LEFT JOIN LATERAL (
        SELECT id,seq,role,created_at,version,generation_id AS "generationId",
          CASE WHEN content_ref IS NOT NULL THEN 'PRIVATE_TEXT' WHEN generation_id IS NOT NULL THEN 'SEGMENTS'
            WHEN octet_length(content_text)>4096 THEN 'PRIVATE_TEXT' ELSE 'INLINE' END AS "bodyKind",
          CASE WHEN content_ref IS NULL AND generation_id IS NULL AND octet_length(content_text) BETWEEN 1 AND 4096 THEN content_text END AS content_text
        FROM messages
        WHERE user_id=p.user_id AND conversation_id=c.id AND project_id=p.id AND seq>0
          AND ($3::int IS NULL OR seq<$3)
          AND (($5::boolean AND (content_ref IS NOT NULL OR generation_id IS NOT NULL OR octet_length(content_text)>0))
            OR (content_ref IS NULL AND generation_id IS NULL AND octet_length(content_text) BETWEEN 1 AND 4096))
          AND ((role='USER' AND status='RECEIVED') OR (role='ASSISTANT' AND status='COMPLETE'))
        ORDER BY seq DESC LIMIT $4
      ) m ON true
      WHERE p.user_id=$1 AND p.id=$2 AND p.status='ACTIVE'
      ORDER BY m.seq DESC
    `,[userId,projectId,before,limit+1,extended]);
    if(!rows.length)return denied(404,"NOT_FOUND");
    const items=rows.flatMap(r=>{
      if(r.id===null||r.seq===null||r.role===null||r.createdAt===null||r.version===null||r.bodyKind===null)return [];
      const basic={id:r.id,seq:r.seq,role:r.role,text:r.text,createdAt:r.createdAt};
      return [extended?{...basic,version:r.version,bodyKind:r.bodyKind,generationId:r.generationId}:basic];
    }).slice(0,limit);
    const oldest=items.at(-1);
    let nextCursor:string|null=null;
    if(oldest&&rows.length>limit){
      const seqData=Buffer.alloc(4);seqData.writeUInt32BE(oldest.seq);
      nextCursor=Buffer.concat([seqData,tag(oldest.seq)]).toString("base64url");
    }
    return ok({projectId,items:items.reverse(),nextCursor},requestId,{"cache-control":"private, no-store"});
  });
}
export default createProjectHistoryHttp();
export const config:Config={path:"/api/v1/projects/:id/chat/history"};
