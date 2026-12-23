import {createHash,randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {projectRepository} from "../../src/server/projects/repository.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {makeChatRevision} from "../../src/server/chat/revisions.js";
import {makeChatHistory} from "../../src/server/chat/history.js";
import {PrivateObjectStore} from "../../src/server/storage/private-object-store.js";
import {listArtifacts,previewArtifact} from "../../src/server/artifacts/library.js";
import {UploadService} from "../../src/server/storage/uploads.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==uri)throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};

const post=(body:unknown)=>new Request("https://aion.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
const hash=(b:Uint8Array)=>createHash("sha256").update(b).digest("hex");
const bytes=(s:string)=>new TextEncoder().encode(s);

describe.runIf(enabled)("project chat admission (Fase 03)",()=>{
  it("admits project turns for the owner only, binds message+task, and keeps scopes disjoint",async()=>{
    const db=new Pg({connectionString:uri}),owner=randomUUID(),other=randomUUID();
    try{
      for(const id of [owner,other])await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Admission fixture','ACTIVE')",[id,id]);
      const repo=projectRepository(db,owner);
      const a=(await repo.create({name:"Project A",slug:"adm-alpha"}))!,b=(await repo.create({name:"Project B",slug:"adm-beta"}))!;
      const otherProject=(await projectRepository(db,other).create({name:"Foreign",slug:"adm-foreign"}))!;
      const admitAs=(userId:string)=>makeChatAdmission({pool:db,allowStoredText:true,authenticate:async()=>({userId,csrfValid:true})});
      const admit=admitAs(owner);

      // Main admission keeps the original receipt shape (no projectId key).
      const mainRes=await admit(post({clientMessageId:randomUUID(),text:"Main hello"}));
      expect(mainRes.status).toBe(202);
      const mainReceipt=await mainRes.json() as Record<string,unknown>;
      expect(mainReceipt).not.toHaveProperty("projectId");
      const {rows:[mainMsg]}=await db.query<{project_id:string|null}>("SELECT project_id FROM messages WHERE user_id=$1 AND id=$2",[owner,mainReceipt.messageId]);
      expect(mainMsg?.project_id).toBeNull();

      // Project admission: 202, receipt carries the project, and both the
      // message and its task are bound to the project scope.
      const clientMessageId=randomUUID();
      const res=await admit(post({clientMessageId,projectId:a.id,text:"Alpha hello"}));
      expect(res.status).toBe(202);
      const receipt=await res.json() as {messageId:string;taskId:string;projectId:string};
      expect(receipt.projectId).toBe(a.id);
      const {rows:[msg]}=await db.query<{project_id:string|null}>("SELECT project_id FROM messages WHERE user_id=$1 AND id=$2",[owner,receipt.messageId]);
      expect(msg?.project_id).toBe(a.id);
      const {rows:[task]}=await db.query<{project_id:string|null;authorized_scope:{kind:string;projectId:string}|null}>("SELECT project_id,authorized_scope FROM tasks WHERE user_id=$1 AND id=$2",[owner,receipt.taskId]);
      expect(task?.project_id).toBe(a.id);
      expect(task?.authorized_scope).toEqual({kind:"AION_PROJECT_CHAT_V1",projectId:a.id});

      // Idempotent replay returns the same receipt; the same client id
      // with a different project is a conflict, never a silent rebind.
      expect(await (await admit(post({clientMessageId,projectId:a.id,text:"Alpha hello"}))).json()).toEqual(receipt);
      expect((await admit(post({clientMessageId,projectId:b.id,text:"Alpha hello"}))).status).toBe(409);

      // DENIED: another account's project, addressed by either account,
      // is a plain 404 and writes nothing.
      const before=await db.query<{n:number}>("SELECT count(*)::int AS n FROM messages WHERE user_id=$1",[owner]);
      expect((await admit(post({clientMessageId:randomUUID(),projectId:otherProject.id,text:"cross"}))).status).toBe(404);
      expect((await admitAs(other)(post({clientMessageId:randomUUID(),projectId:a.id,text:"cross"}))).status).toBe(404);
      expect((await admit(post({clientMessageId:randomUUID(),projectId:randomUUID(),text:"ghost"}))).status).toBe(404);
      const after=await db.query<{n:number}>("SELECT count(*)::int AS n FROM messages WHERE user_id=$1",[owner]);
      expect(after.rows[0]?.n).toBe(before.rows[0]?.n);

      // Malformed projectId is a bad request, not a fallback to Main.
      expect((await admit(post({clientMessageId:randomUUID(),projectId:"not-a-uuid",text:"bad"}))).status).toBe(400);

      // The project turn never appears in Main history.
      const history=makeChatHistory({db,cursorKey:Buffer.alloc(32,7),authenticate:async()=>({userId:owner})});
      const histRes=await history(new Request("https://aion.test/api/v1/chat/messages"));
      const histBody=await histRes.json() as {messages:{id:string}[]};
      expect(histBody.messages.map(m=>m.id)).toContain(mainReceipt.messageId);
      expect(histBody.messages.map(m=>m.id)).not.toContain(receipt.messageId);

      // DENIED: archived project refuses new turns.
      await repo.patch(b.id,{expectedVersion:1,fields:{status:"ARCHIVED"}});
      expect((await admit(post({clientMessageId:randomUUID(),projectId:b.id,text:"too late"}))).status).toBe(404);

      // Revisions inherit the target's scope: editing the project message
      // produces a project-scoped revision and task.
      const revise=makeChatRevision({pool:db,allowStoredText:true,authenticate:async()=>({userId:owner,csrfValid:true})});
      const edit=()=>revise(new Request("https://aion.test/api/v1/chat/revisions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clientMessageId:randomUUID(),expectedVersion:1,text:"Alpha corrected"})}),receipt.messageId,"EDIT");
      expect((await edit()).status).toBe(409);
      await db.query("UPDATE tasks SET status='COMPLETED' WHERE user_id=$1 AND id=$2",[owner,receipt.taskId]);
      const editRes=await edit();
      expect(editRes.status).toBe(202);
      const editReceipt=await editRes.json() as {messageId:string;taskId:string};
      const {rows:[editMsg]}=await db.query<{project_id:string|null;revision_of_id:string|null}>("SELECT project_id,revision_of_id FROM messages WHERE user_id=$1 AND id=$2",[owner,editReceipt.messageId]);
      expect(editMsg?.project_id).toBe(a.id);
      expect(editMsg?.revision_of_id).toBe(receipt.messageId);
      const {rows:[editTask]}=await db.query<{project_id:string|null}>("SELECT project_id FROM tasks WHERE user_id=$1 AND id=$2",[owner,editReceipt.taskId]);
      expect(editTask?.project_id).toBe(a.id);
    }finally{await db.end();}
  });

  it("resolves stored text files only inside their own scope",async()=>{
    const db=new Pg({connectionString:uri}),owner=randomUUID();
    const data=new Map<string,ArrayBuffer>();
    const driver={get:async(k:string)=>data.get(k)??null,set:async(k:string,v:ArrayBuffer)=>{if(data.has(k))return {modified:false};data.set(k,v);return {modified:true};}};
    const policy={partBytes:64,maxUploadBytes:100000,ownerQuotaBytes:200000,ttlSeconds:3600};
    try{
      await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'File scope fixture','ACTIVE')",[owner,owner]);
      const repo=projectRepository(db,owner);
      const a=(await repo.create({name:"Project A",slug:"file-alpha"}))!,b=(await repo.create({name:"Project B",slug:"file-beta"}))!;
      const uploads=new UploadService(db,new PrivateObjectStore(driver,policy.partBytes),policy);
      const content=bytes("project file body");
      const up=await uploads.create(owner,{displayName:"note.txt",mimeType:"text/plain",expectedBytes:content.length,sha256:hash(content),purpose:"CHAT_TEXT"},a.id);
      await expect(uploads.status(owner,up.uploadId)).rejects.toMatchObject({status:404});
      await expect(uploads.status(owner,up.uploadId,b.id)).rejects.toMatchObject({status:404});
      await expect(uploads.status(randomUUID(),up.uploadId,a.id)).rejects.toMatchObject({status:404});
      await expect(uploads.put(owner,up.uploadId,1,content,hash(content),b.id)).rejects.toMatchObject({status:404});
      await expect(uploads.complete(owner,up.uploadId)).rejects.toMatchObject({status:404});
      await expect(uploads.cancel(owner,up.uploadId,b.id)).rejects.toMatchObject({status:404});
      await uploads.put(owner,up.uploadId,1,content,hash(content),a.id);
      expect((await uploads.complete(owner,up.uploadId,a.id)).status).toBe("READY");
      const admit=makeChatAdmission({pool:db,allowStoredText:true,authenticate:async()=>({userId:owner,csrfValid:true})});
      // Same project: accepted. Main Chat and the sibling project: 404.
      expect((await admit(post({clientMessageId:randomUUID(),projectId:a.id,contentRef:up.artifactId}))).status).toBe(202);
      expect((await admit(post({clientMessageId:randomUUID(),contentRef:up.artifactId}))).status).toBe(404);
      expect((await admit(post({clientMessageId:randomUUID(),projectId:b.id,contentRef:up.artifactId}))).status).toBe(404);
      // The project-scoped open serves the file; the account open does not.
      const opened=await uploads.openProjectText(owner,a.id,up.artifactId);
      expect(await new Response(opened.stream).text()).toBe("project file body");
      await expect(uploads.openProjectText(owner,b.id,up.artifactId)).rejects.toMatchObject({status:404});
      await expect(uploads.openText(owner,up.artifactId)).rejects.toMatchObject({status:404});
      const attach=makeChatAdmission({pool:db,allowFileSources:true,allowStoredText:false,authenticate:async()=>({userId:owner,csrfValid:true})});
      const request=(projectId?:string)=>post({clientMessageId:randomUUID(),text:"Review the text",attachmentIds:[up.artifactId],...(projectId?{projectId}:{})});
      expect((await attach(request(b.id))).status).toBe(404);
      expect((await attach(request())).status).toBe(404);
      const accepted=await attach(request(a.id));
      expect(accepted.status).toBe(202);
      const {rows:[task]}=await db.query<{project_id:string;acceptance:{chatReferences:{files:{id:string;sha256:string}[]}}}>("SELECT project_id,acceptance FROM tasks WHERE user_id=$1 AND project_id=$2 AND acceptance ? 'chatReferences'",[owner,a.id]);
      expect(task?.acceptance.chatReferences.files[0]).toMatchObject({id:up.artifactId,sha256:hash(content)});
      expect(await uploads.readTextRange(owner,up.artifactId,0,content.length,hash(content),a.id)).toEqual(content);
      expect((await listArtifacts(db,owner,{projectId:a.id})).entries.map(x=>x.id)).toContain(up.artifactId);
      expect((await listArtifacts(db,owner,{projectId:null})).entries.map(x=>x.id)).not.toContain(up.artifactId);
      expect(await previewArtifact(db,owner,up.artifactId)).toBeNull();
      expect(await previewArtifact(db,owner,up.artifactId,{projectId:b.id})).toBeNull();
      expect(await previewArtifact(db,owner,up.artifactId,{projectId:a.id,textReader:{
        readRange:(user,id,offset,length,sourceHash,project)=>uploads.readLibraryTextRange(user,id,offset,length,sourceHash,project)
      }})).toMatchObject({preview:{type:"text",text:"project file body",truncated:false}});
      await expect(uploads.readTextRange(owner,up.artifactId,0,content.length,hash(content),b.id)).rejects.toMatchObject({status:404});
      const attachment=await uploads.create(owner,{displayName:"reference.txt",mimeType:"text/plain",expectedBytes:content.length,sha256:hash(content),purpose:"ATTACHMENT"},a.id);
      await uploads.put(owner,attachment.uploadId,1,content,hash(content),a.id);
      expect((await uploads.complete(owner,attachment.uploadId,a.id)).status).toBe("READY");
      expect(await uploads.readLibraryTextRange(owner,attachment.artifactId,0,content.length,hash(content),a.id)).toEqual(content);
      await expect(uploads.readTextRange(owner,attachment.artifactId,0,content.length,hash(content),a.id)).rejects.toMatchObject({status:404});
      await expect(uploads.readLibraryTextRange(owner,attachment.artifactId,0,content.length,hash(content),b.id)).rejects.toMatchObject({status:404});
      expect(await repo.patch(a.id,{expectedVersion:a.version,fields:{status:"ARCHIVED"}})).toMatchObject({kind:"UPDATED"});
      await expect(uploads.status(owner,up.uploadId,a.id)).rejects.toMatchObject({status:404});
      await expect(uploads.openProjectText(owner,a.id,up.artifactId)).rejects.toMatchObject({status:404});
      expect((await listArtifacts(db,owner,{projectId:a.id})).entries).toEqual([]);
      expect(await previewArtifact(db,owner,up.artifactId,{projectId:a.id})).toBeNull();
    }finally{await db.end();}
  });
});
