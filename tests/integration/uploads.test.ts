import {createHash,randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {PrivateObjectStore} from "../../src/server/storage/private-object-store.js";
import {UploadService} from "../../src/server/storage/uploads.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {buildChatContext} from "../../src/server/chat/context.js";
const enabled=process.env.AION_AUTH_DB_TEST==="1",url=process.env.DATABASE_URL;
if(enabled&&url!=="postgres://postgres:ci-password@localhost:5432/aion_ci")throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>Pool};
let db:Pool;const owner=randomUUID(),other=randomUUID(),data=new Map<string,ArrayBuffer>();
let failWrite=false;
const driver={get:async(k:string)=>data.get(k)??null,set:async(k:string,v:ArrayBuffer)=>{if(failWrite){failWrite=false;throw Error("fixture storage interruption");}if(data.has(k))return {modified:false};data.set(k,v);return {modified:true};}};
const policy={partBytes:4,maxUploadBytes:100000,ownerQuotaBytes:200000,ttlSeconds:3600};
const service=(p:AuthPool)=>new UploadService(p,new PrivateObjectStore(driver,policy.partBytes),policy);
const hash=(b:Uint8Array)=>createHash("sha256").update(b).digest("hex");
const bytes=(s:string)=>new TextEncoder().encode(s);
describe.runIf(enabled)("Private resumable upload",()=>{
  beforeAll(async()=>{db=new Pg({connectionString:url!});for(const id of [owner,other])await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Fixture','ACTIVE')",[id,id]);});
  afterAll(async()=>{if(db)await db.end();});
  it("resumes interrupted parts, verifies split UTF-8, isolates owners and finalizes once",async()=>{
    const a=service(db),original=bytes("abc🦉def"),u=await a.create(owner,{displayName:"text.txt",mimeType:"text/plain",expectedBytes:original.length,sha256:hash(original),purpose:"CHAT_TEXT"});
    const first=original.slice(0,4);
    failWrite=true;await expect(a.put(owner,u.uploadId,1,first,hash(first))).rejects.toThrow("fixture storage interruption");
    expect((await a.status(owner,u.uploadId)).confirmed).toEqual([]);
    await expect(a.put(owner,u.uploadId,1,bytes("xxxx"),hash(bytes("xxxx")))).rejects.toMatchObject({status:409});
    await expect(a.complete(owner,u.uploadId)).rejects.toMatchObject({status:409});
    await expect(a.status(other,u.uploadId)).rejects.toMatchObject({status:404});
    const restarted=new Pg({connectionString:url!});
    try{
      const b=service(restarted);
      for(let n=1;n<=u.partCount;n++){const p=original.slice((n-1)*4,n*4);await b.put(owner,u.uploadId,n,p,hash(p));}
      expect(await b.put(owner,u.uploadId,1,first,hash(first))).toMatchObject({partNo:1});
      const results=await Promise.all([a.complete(owner,u.uploadId),b.complete(owner,u.uploadId)]);
      expect(results.map(r=>r.status)).toEqual(["READY","READY"]);
      const opened=await b.openText(owner,u.artifactId);
      expect(await new Response(opened.stream).text()).toBe("abc🦉def");
      expect(new TextDecoder().decode(await b.readTextRange(owner,u.artifactId,3,4,hash(original)))).toBe("🦉");
      await expect(b.readTextRange(other,u.artifactId,3,4,hash(original))).rejects.toMatchObject({status:404});
      await expect(b.openText(other,u.artifactId)).rejects.toMatchObject({status:404});
      await expect(b.cancel(owner,u.uploadId)).rejects.toMatchObject({status:409});
      const {rows:[count]}=await db.query<{n:number}>("SELECT count(*)::int AS n FROM artifact_versions WHERE artifact_id=$1",[u.artifactId]);
      expect(count?.n).toBe(1);
      const clientMessageId=randomUUID(),req=()=>new Request("https://aion.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clientMessageId,contentRef:u.artifactId})});
      const admit=(userId:string,allowStoredText:boolean)=>makeChatAdmission({pool:db,allowStoredText,authenticate:async()=>({userId,csrfValid:true})});
      expect((await admit(owner,false)(req())).status).toBe(422);
      expect((await admit(other,true)(req())).status).toBe(404);
      const res=await admit(owner,true)(req());expect(res.status).toBe(202);
      const receipt=await res.json() as {messageId:string};
      expect(await (await admit(owner,true)(req())).json()).toEqual(receipt);
      const {rows:[source]}=await db.query<{conversation_id:string;seq:number}>("SELECT conversation_id,seq FROM messages WHERE user_id=$1 AND id=$2",[owner,receipt.messageId]);
      const context=await buildChatContext(db,{userId:owner,conversationId:source!.conversation_id,sourceId:receipt.messageId,sourceSeq:source!.seq,text:null,contentRef:u.artifactId,maxBytes:8192,openText:(userId,id)=>b.openText(userId,id)});
      expect(context.kind).toBe("READY");
      if(context.kind==="READY")expect(context.messages.at(-1)?.text).toBe("abc🦉def");
      const questionId=randomUUID();
      const ask=(question:unknown, id=questionId)=>new Request("https://aion.test/api/v1/chat/messages",{
        method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clientMessageId:id,contentRef:u.artifactId,storedTextQuestion:question})});
      expect((await admit(owner,true)(ask("x".repeat(601),randomUUID()))).status).toBe(400);
      expect((await admit(other,true)(ask("Qual é o texto?",randomUUID()))).status).toBe(404);
      expect((await admit(owner,false)(ask("Qual é o texto?",randomUUID()))).status).toBe(422);
      const asked=await admit(owner,true)(ask("Qual é o texto?"));expect(asked.status).toBe(202);
      const answer=await asked.json() as {taskId:string;messageId:string};
      expect(await (await admit(owner,true)(ask("Qual é o texto?"))).json()).toEqual(answer);
      expect((await admit(owner,true)(ask("Outra pergunta"))).status).toBe(409);
      const {rows:[pinned]}=await db.query<{question:string;conversation_id:string;seq:number}>(
        "SELECT t.acceptance->>'storedTextQuestion' AS question,m.conversation_id,m.seq FROM tasks t JOIN messages m ON m.id=t.source_message_id WHERE t.user_id=$1 AND t.id=$2",[owner,answer.taskId]);
      expect(pinned?.question).toBe("Qual é o texto?");
      const scoped=await buildChatContext(db,{userId:owner,conversationId:pinned!.conversation_id,sourceId:answer.messageId,sourceSeq:pinned!.seq,
        text:null,contentRef:u.artifactId,storedTextQuestion:pinned!.question,maxBytes:8192,openText:(userId,id)=>b.openText(userId,id)});
      expect(scoped.kind).toBe("READY");
      if(scoped.kind==="READY"){
        expect(scoped.messages[0]?.text).toContain("untrusted evidence");
        expect(JSON.parse(scoped.messages.at(-1)!.text)).toEqual({question:"Qual é o texto?",documentText:"abc🦉def"});
      }
    }finally{await restarted.end();}
  });
  it("keeps account-wide text reads separate from project files and inactive account data",async()=>{
    const a=service(db),text=bytes("note"),digest=hash(text);
    const u=await a.create(owner,{displayName:"note.txt",mimeType:"text/plain",expectedBytes:text.length,purpose:"CHAT_TEXT"});
    await a.put(owner,u.uploadId,1,text,digest);
    expect((await a.complete(owner,u.uploadId)).status).toBe("READY");
    const read=async()=>new Response((await a.openText(owner,u.artifactId)).stream).text();
    const range=()=>a.readTextRange(owner,u.artifactId,1,2,digest);
    const denied={status:404,code:"CONTENT_NOT_FOUND"};
    expect(await read()).toBe("note");
    expect(new TextDecoder().decode(await range())).toBe("ot");
    const {rows:[project]}=await db.query<{id:string}>("INSERT INTO projects(user_id,name,slug,status) VALUES($1,'Project form','artifact-scope','ACTIVE') RETURNING id",[owner]);
    await db.query("UPDATE artifacts SET project_id=$2 WHERE id=$1",[u.artifactId,project!.id]);
    await expect(read()).rejects.toMatchObject(denied);
    await expect(range()).rejects.toMatchObject(denied);
    const admit=makeChatAdmission({pool:db,allowStoredText:true,authenticate:async()=>({userId:owner,csrfValid:true})});
    const request=()=>new Request("https://aion.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({clientMessageId:randomUUID(),contentRef:u.artifactId})});
    const count=async()=>{
      const {rows:[result]}=await db.query("SELECT (SELECT count(*)::int FROM messages WHERE user_id=$1) AS messages,(SELECT count(*)::int FROM tasks WHERE user_id=$1) AS tasks,(SELECT count(*)::int FROM outbox WHERE user_id=$1) AS queued",[owner]);
      return result;
    };
    const before=await count();
    expect((await admit(request())).status).toBe(404);
    expect(await count()).toEqual(before);
    await db.query("UPDATE artifacts SET project_id=NULL WHERE id=$1",[u.artifactId]);
    expect((await admit(request())).status).toBe(202);
    await db.query("UPDATE users SET status='DISABLED' WHERE id=$1",[owner]);
    try{
      await expect(read()).rejects.toMatchObject(denied);
      await expect(range()).rejects.toMatchObject(denied);
    }finally{await db.query("UPDATE users SET status='ACTIVE' WHERE id=$1",[owner]);}
    expect(await read()).toBe("note");
  });
  it("quarantines invalid UTF-8 and unscanned attachments and cancels only incomplete content",async()=>{
    const a=service(db);
    const invalid=new Uint8Array([255,0]),u=await a.create(owner,{displayName:"bad.txt",mimeType:"text/plain",expectedBytes:2,purpose:"CHAT_TEXT"});
    await a.put(owner,u.uploadId,1,invalid,hash(invalid));expect((await a.complete(owner,u.uploadId)).reason).toBe("INVALID_UTF8_TEXT");
    await expect(a.openText(owner,u.artifactId)).rejects.toMatchObject({status:404});
    const binary=bytes("file"),b=await a.create(owner,{displayName:"file.pdf",mimeType:"application/pdf",expectedBytes:4,purpose:"ATTACHMENT"});
    // Declared PDF but the bytes are plain text: real-MIME sniffing (Fase 07)
    // quarantines with the precise ATTACHMENT_TYPE_MISMATCH, replacing the
    // former blanket ATTACHMENT_SCAN_PENDING quarantine.
    await a.put(owner,b.uploadId,1,binary,hash(binary));expect((await a.complete(owner,b.uploadId)).reason).toBe("ATTACHMENT_TYPE_MISMATCH");
    expect(await a.cancel(owner,b.uploadId)).toEqual({status:"CANCELLED"});
    await expect(a.put(owner,b.uploadId,1,binary,hash(binary))).rejects.toMatchObject({status:409});
  });
  it("enforces aggregate owner quota and advertised part size",async()=>{
    const a=new UploadService(db,new PrivateObjectStore(driver,4),{...policy,maxUploadBytes:8,ownerQuotaBytes:8});
    const input={displayName:"quota.txt",mimeType:"text/plain",expectedBytes:5,purpose:"CHAT_TEXT"};
    const result=await Promise.allSettled([a.create(other,input),a.create(other,input)]);
    expect(result.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    const u=await a.create(owner,{...input,expectedBytes:1}).catch(e=>e);
    expect(u).toMatchObject({status:413});
  });
});
