import {createHmac,timingSafeEqual} from "node:crypto";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";

const uuid=z.string().uuid();
type Row={id:string|null;seq:number|null;role:"USER"|"ASSISTANT"|null;text:string|null;createdAt:Date|null};
export function createProjectHistoryHttp({enabled=()=>process.env.AION_PROJECTS_ENABLED==="1"&&
  process.env.AION_PROJECT_HISTORY_ENABLED==="1",authenticate=requireSession}={}){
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
    const limitParam=params.get("limit")??"25",limit=Number(limitParam),cursor=params.get("cursor");
    if(!/^[1-9][0-9]?$/.test(limitParam)||limit>50||params.getAll("limit").length>1||params.getAll("cursor").length>1||
      [...params.keys()].some(k=>k!=="limit"&&k!=="cursor")||(cursor!==null&&!/^[A-Za-z0-9_-]{48}$/.test(cursor)))
      return denied(400,"INVALID_PAGE");
    const userId=principal.userId,projectId=parsed.data.toLowerCase();
    const key=createHmac("sha256",rt.config.sessionSecret).update("aion:project-chat-history:v1").digest();
    const tag=(seq:number)=>createHmac("sha256",key).update(JSON.stringify([userId,projectId,seq])).digest();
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
      SELECT m.id,m.seq,m.role,m.content_text AS text,m.created_at AS "createdAt"
      FROM projects p JOIN users u ON u.id=p.user_id AND u.status='ACTIVE'
      LEFT JOIN conversations c ON c.user_id=p.user_id AND c.kind='MAIN'
      LEFT JOIN LATERAL (
        SELECT id,seq,role,content_text,created_at FROM messages
        WHERE user_id=p.user_id AND conversation_id=c.id AND project_id=p.id AND seq>0
          AND ($3::int IS NULL OR seq<$3)
          AND content_ref IS NULL AND generation_id IS NULL AND octet_length(content_text) BETWEEN 1 AND 4096
          AND ((role='USER' AND status='RECEIVED') OR (role='ASSISTANT' AND status='COMPLETE'))
        ORDER BY seq DESC LIMIT $4
      ) m ON true
      WHERE p.user_id=$1 AND p.id=$2 AND p.status='ACTIVE'
      ORDER BY m.seq DESC
    `,[userId,projectId,before,limit+1]);
    if(!rows.length)return denied(404,"NOT_FOUND");
    const items=rows.filter((r):r is Required<{[K in keyof Row]:NonNullable<Row[K]>}>=>r.id!==null&&r.seq!==null&&r.role!==null&&r.text!==null&&r.createdAt!==null).slice(0,limit);
    const oldest=items.at(-1);
    let nextCursor:string|null=null;
    if(oldest&&rows.length>limit){
      const seqData=Buffer.alloc(4);seqData.writeUInt32BE(oldest.seq);
      nextCursor=Buffer.concat([seqData,tag(oldest.seq)]).toString("base64url");
    }
    return ok({projectId,items:items.reverse(),nextCursor},requestId);
  });
}
export default createProjectHistoryHttp();
export const config:Config={path:"/api/v1/projects/:id/chat/history"};
