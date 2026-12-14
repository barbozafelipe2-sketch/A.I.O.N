import {randomUUID} from "node:crypto";
import {z} from "zod";
import type {AuthPool} from "../../auth/identity.js";
import {sha256Hex} from "../../auth/oidc.js";
import {sources} from "../search/service.js";
import type {Service} from "./oauth.js";

const drive="https://www.googleapis.com/drive/v3/files";
const mime={drive:"application/json",docs:"application/vnd.google-apps.document",sheets:"application/vnd.google-apps.spreadsheet"};
const fileId=z.string().regex(/^[\w-]{1,200}$/);
export async function exportSources(pool:AuthPool,user:string,task:string,service:Service,token:string,folder:string){
  const evidence=await sources(pool,user,task);
  if(!evidence)throw Error("NOT_FOUND");
  const json=JSON.stringify(evidence,null,2);
  const key=sha256Hex(JSON.stringify([user,task,service,folder,json]));
  const signal=AbortSignal.timeout(18000);
  async function request(url:string,method="GET",body?:string,type="application/json"){
    const r=await fetch(url,{method,body,signal,redirect:"error",
      headers:{authorization:"Bearer "+token,"content-type":type}});
    if(!r.ok)throw Error("CHECK_EXPORT");
    return r;
  }
  const target=z.object({mimeType:z.string(),trashed:z.boolean(),ownedByMe:z.boolean(),shared:z.boolean(),capabilities:z.object({canAddChildren:z.boolean()})}).parse(await (await request(drive+"/"+folder+
    "?fields=mimeType,trashed,ownedByMe,shared,capabilities(canAddChildren)")).json());
  if(target.mimeType!=="application/vnd.google-apps.folder"||target.trashed!==false||
    target.ownedByMe!==true||target.shared!==false||target.capabilities?.canAddChildren!==true)
    throw Error("FOLDER_DENIED");
  // Append-only events. The unique PK reserves the only create attempt, including across cold starts.
  async function event(kind:string,remote?:string){
    const id=sha256Hex(kind+key).slice(0,32);
    const result=await pool.query(`INSERT INTO audit_events
      (id,user_id,actor_type,actor_id,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,$2,'USER',$2::uuid::text,$3,'PUBLIC_SEARCH',$4,$5,now()) ON CONFLICT(id) DO NOTHING RETURNING id`,
      [id,user,"WORKSPACE_"+kind,task,JSON.stringify({service,key,remote})]);
    return result.rows.length===1;
  }
  const query=new URLSearchParams({q:"trashed=false and '"+folder+"' in parents and appProperties has { key='aion' and value='"+key+"' }",
    fields:"files(id,mimeType),incompleteSearch",pageSize:"2"});
  const existing=z.object({files:z.array(z.object({id:fileId,mimeType:z.string()})).max(1),
    incompleteSearch:z.literal(false).optional()}).parse(await (await request(drive+"?"+query)).json());
  let id=existing.files[0]?.id;
  const lines=evidence.sources.map(s=>[s.title,s.url]);
  const text=lines.map(row=>row.join("\n")).join("\n\n");
  const values=[["Título","URL"],...lines];
  if(!id){
    if(!await event("RESERVED"))throw Error("CHECK_EXPORT");
    const meta={name:"AION - Fontes "+task+(service==="drive"?".json":""),parents:[folder],
      mimeType:mime[service],appProperties:{aion:key}};
    const boundary=randomUUID();
    const part=(type:string,data:string)=>"--"+boundary+"\r\nContent-Type: "+type+"; charset=UTF-8\r\n\r\n"+data+"\r\n";
    const upload=part("application/json",JSON.stringify(meta))+
      (service==="docs"?part("text/plain",text):part("application/json",json))+"--"+boundary+"--\r\n";
    const created=service==="sheets"?await request(drive,"POST",JSON.stringify(meta)):
      await request("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart","POST",upload,
        "multipart/related; boundary="+boundary);
    id=z.object({id:fileId}).parse(await created.json()).id;
    await event("CREATED",id);
    if(service==="sheets"){
      await request("https://sheets.googleapis.com/v4/spreadsheets/"+id+"/values/A1?valueInputOption=RAW",
        "PUT",JSON.stringify({values}));
    }
  }else if(existing.files[0]?.mimeType!==mime[service])throw Error("CHECK_EXPORT");
  let valid=false;
  if(service==="drive")valid=await (await request(drive+"/"+id+"?alt=media")).text()===json;
  if(service==="sheets"){
    const sheet=await request("https://sheets.googleapis.com/v4/spreadsheets/"+id+"/values/A1:B"+values.length+"?valueRenderOption=FORMULA");
    valid=JSON.stringify(z.object({values:z.array(z.array(z.string()))}).parse(await sheet.json()).values)===JSON.stringify(values);
  }
  if(service==="docs"){
    const doc=await request("https://docs.googleapis.com/v1/documents/"+id);
    const run=z.object({textRun:z.object({content:z.string()}).optional()});
    const block=z.object({paragraph:z.object({elements:z.array(run)}).optional()});
    const content=z.object({body:z.object({content:z.array(block)})}).parse(await doc.json()).body.content;
    const actual=content.flatMap(b=>b.paragraph?.elements??[]).map(e=>e.textRun?.content??"").join("");
    valid=actual.replace(/\n$/,"")===text;
  }
  if(!valid)throw Error("CHECK_EXPORT");
  await event("VERIFIED",id);
  return {id,receipt:key};
}

export async function privateFolder(pool:AuthPool,user:string,service:Service,token?:string){
  const key=sha256Hex("workspace-folder:"+user+":"+service);
  const {rows:[saved]}=await pool.query<{folder:string}>(
    "SELECT safe_metadata->>'folder' AS folder FROM audit_events WHERE user_id=$1 AND event_type='WORKSPACE_FOLDER' AND resource_id=$2 LIMIT 1",
    [user,key]);
  if(saved)return fileId.parse(saved.folder);
  if(!token)return null;
  const headers={authorization:"Bearer "+token,"content-type":"application/json"};
  const signal=AbortSignal.timeout(11000);
  const q="trashed=false and mimeType='application/vnd.google-apps.folder' and appProperties has { key='aionFolder' and value='"+key+"' }";
  const list=await fetch(drive+"?"+new URLSearchParams({q,fields:"files(id),incompleteSearch"}),{headers,signal,redirect:"error"});
  if(!list.ok)throw Error("CHECK_FOLDER");
  const result=z.object({files:z.array(z.object({id:fileId})).max(1),incompleteSearch:z.literal(false).optional()}).parse(await list.json());
  let folder=result.files[0]?.id;
  if(!folder){
    const claim=await pool.query(`INSERT INTO audit_events(id,user_id,actor_type,event_type,resource_type,resource_id,occurred_at)
      VALUES($1,$2,'USER','WORKSPACE_FOLDER_RESERVED','WORKSPACE',$3,now()) ON CONFLICT(id) DO NOTHING RETURNING id`,
      [key.slice(0,32),user,key]);
    if(!claim.rows.length)throw Error("CHECK_FOLDER");
    const res=await fetch(drive,{method:"POST",headers,signal,redirect:"error",body:JSON.stringify({
      name:"AION - Fontes - "+service,mimeType:"application/vnd.google-apps.folder",appProperties:{aionFolder:key}})});
    if(!res.ok)throw Error("CHECK_FOLDER");
    folder=z.object({id:fileId}).parse(await res.json()).id;
  }
  await pool.query(`INSERT INTO audit_events(id,user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
    VALUES($1,$2,'USER','WORKSPACE_FOLDER','WORKSPACE',$3,$4,now()) ON CONFLICT(id) DO NOTHING`,
    [key.slice(32),user,key,JSON.stringify({folder,service})]);
  return folder;
}
