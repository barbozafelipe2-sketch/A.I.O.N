import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {projectRepository} from "../../src/server/projects/repository.js";
import {makeChatRevision} from "../../src/server/chat/revisions.js";
import {searchConversationHistory} from "../../src/server/chat/retrieval.js";
import {
  changePersonalMemory,confirmPersonalMemory,proposePersonalMemory,readPersonalRecall,
} from "../../src/server/memory/personal-memory.js";
import {consolidateConversation,listConsolidations} from "../../src/server/memory/consolidation.js";
import {
  authorizeContextLink,listContextLinks,readSharedContext,revokeContextLink,
} from "../../src/server/projects/context-sharing.js";
import {openProjectArtifactText,readProjectArtifactLink} from "../../src/server/projects/artifact-access.js";
import {PrivateObjectStore} from "../../src/server/storage/private-object-store.js";
import {UploadService} from "../../src/server/storage/uploads.js";
import {createHash} from "node:crypto";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==uri)throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};
const hash=(b:Uint8Array)=>createHash("sha256").update(b).digest("hex");
const bytes=(s:string)=>new TextEncoder().encode(s);

async function seedUser(db:Pool){
  const id=randomUUID();
  await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Memory fixture','ACTIVE')",[id,id]);
  const conversation=randomUUID();
  await db.query("INSERT INTO conversations(id,user_id,kind) VALUES($1,$2,'MAIN')",[conversation,id]);
  return {id,conversation};
}
async function seedMessage(db:Pool,owner:string,conversation:string,seq:number,text:string,projectId:string|null=null,revisionOf:string|null=null){
  const id=randomUUID();
  await db.query("INSERT INTO messages(id,user_id,conversation_id,project_id,role,status,seq,content_text,revision_of_id) VALUES($1,$2,$3,$4,'USER','RECEIVED',$5,$6,$7)",
    [id,owner,conversation,projectId,seq,text,revisionOf]);
  return id;
}

describe.runIf(enabled)("personal memory lifecycle (Fases 02-03)",()=>{
  it("allows only one concurrent confirmation for a canonical key",async()=>{
    const db=new Pg({connectionString:uri});
    try{
      const {id:owner,conversation}=await seedUser(db);
      async function propose(seq:number){
        const sourceMessageId=await seedMessage(db,owner,conversation,seq,"Decision "+seq);
        return proposePersonalMemory(db,owner,{category:"PERSONAL",type:"DECISION",canonicalKey:"decision",content:"Decision "+seq,sourceMessageId});
      }
      const confirm=(memory:{id:string})=>confirmPersonalMemory(db,owner,{memoryId:memory.id,expectedVersion:1});
      const first=[await propose(1),await propose(2)];
      expect((await Promise.all(first.map(confirm))).filter(Boolean)).toHaveLength(1);
      const replacement=[await propose(3),await propose(4)];
      expect((await Promise.all(replacement.map(confirm))).filter(Boolean)).toHaveLength(1);
      const {rows}=await db.query<{id:string}>("SELECT id FROM memories WHERE user_id=$1 AND canonical_key='decision' AND status='ACTIVE'",[owner]);
      expect(rows).toHaveLength(1);
      expect(replacement.map(x=>x.id)).toContain(rows[0]?.id);
      expect((await readPersonalRecall(db,owner)).map(m=>m.id)).toEqual([rows[0]?.id]);
    }finally{await db.end();}
  });
  it("proposes from intact sources only, confirms, corrects, supersedes and forgets",async()=>{
    const db=new Pg({connectionString:uri});
    try{
      const {id:owner,conversation}=await seedUser(db);
      const {id:other}=await seedUser(db);
      const source=await seedMessage(db,owner,conversation,1,"Prefiro café sem açúcar");
      const proposed=await proposePersonalMemory(db,owner,{category:"PERSONAL",type:"PREFERENCE",content:"Prefere café sem açúcar",sourceMessageId:source,canonicalKey:"coffee"});
      expect(proposed.status).toBe("CANDIDATE");
      // Not confirmed yet: recall stays empty.
      expect(await readPersonalRecall(db,owner)).toEqual([]);
      // Another owner cannot confirm it.
      expect(await confirmPersonalMemory(db,other,{memoryId:proposed.id,expectedVersion:1})).toBeNull();
      const confirmed=await confirmPersonalMemory(db,owner,{memoryId:proposed.id,expectedVersion:1});
      expect(confirmed?.status).toBe("ACTIVE");
      expect((await readPersonalRecall(db,owner)).map(m=>m.id)).toEqual([proposed.id]);
      // Correction under optimistic versioning.
      const corrected=await changePersonalMemory(db,owner,{memoryId:proposed.id,expectedVersion:2,content:"Prefere café com pouco açúcar"});
      expect(corrected?.content).toBe("Prefere café com pouco açúcar");
      expect(await changePersonalMemory(db,owner,{memoryId:proposed.id,expectedVersion:2,content:"stale"})).toBeNull();
      // A new candidate with the same canonical key supersedes on confirm.
      const source2=await seedMessage(db,owner,conversation,2,"Na verdade, parei com café");
      const next=await proposePersonalMemory(db,owner,{category:"PERSONAL",type:"PREFERENCE",content:"Parou de tomar café",sourceMessageId:source2,canonicalKey:"coffee"});
      await confirmPersonalMemory(db,owner,{memoryId:next.id,expectedVersion:1});
      expect((await readPersonalRecall(db,owner)).map(m=>m.id)).toEqual([next.id]);
      // Forgetting removes it from recall for good.
      await changePersonalMemory(db,owner,{memoryId:next.id,expectedVersion:2});
      expect(await readPersonalRecall(db,owner)).toEqual([]);
      // A revised-away message is not a valid provenance source.
      const stale=await seedMessage(db,owner,conversation,3,"texto antigo");
      await seedMessage(db,owner,conversation,4,"texto novo",null,stale);
      await expect(proposePersonalMemory(db,owner,{category:"EXPERIENCE",type:"EXPERIENCE",content:"x",sourceMessageId:stale}))
        .rejects.toMatchObject({code:"SOURCE_NOT_FOUND"});
    }finally{await db.end();}
  });
});

describe.runIf(enabled)("history retrieval respects corrections (Fase 03)",()=>{
  it("finds current text, never superseded text, and scopes by project",async()=>{
    const db=new Pg({connectionString:uri});
    try{
      const {id:owner,conversation}=await seedUser(db);
      const repo=projectRepository(db,owner);
      const a=(await repo.create({name:"Project A",slug:"ret-alpha"}))!;
      const old=await seedMessage(db,owner,conversation,1,"o rascunho estimava mil reais de orçamento");
      await seedMessage(db,owner,conversation,2,"o orçamento era de dois mil reais",null,old);
      await seedMessage(db,owner,conversation,3,"segredo do projeto alpha",a.id);
      const hits=await searchConversationHistory(db,owner,{query:"orçamento"});
      expect(hits.map(h=>h.snippet)).toEqual(["o orçamento era de dois mil reais"]);
      expect(await searchConversationHistory(db,owner,{query:"rascunho"})).toEqual([]);
      expect((await searchConversationHistory(db,owner,{query:"mil reais"})).map(h=>h.snippet)).toEqual(["o orçamento era de dois mil reais"]);
      // Project text is invisible from Main scope and visible in its own.
      expect(await searchConversationHistory(db,owner,{query:"segredo"})).toEqual([]);
      expect((await searchConversationHistory(db,owner,{query:"segredo",projectId:a.id})).length).toBe(1);
      await expect(searchConversationHistory(db,owner,{query:"segredo",projectId:randomUUID()}))
        .rejects.toMatchObject({code:"PROJECT_NOT_FOUND"});
    }finally{await db.end();}
  });
});

describe.runIf(enabled)("consolidation is auditable and invalidated by corrections (Fase 03)",()=>{
  it("consolidates 2500 messages in resumable non-overlapping windows",async()=>{
    const db=new Pg({connectionString:uri});
    try{
      const {id:owner,conversation}=await seedUser(db);
      await db.query(`INSERT INTO messages(id,user_id,conversation_id,role,status,seq,content_text)
        SELECT gen_random_uuid(),$1,$2,'USER','RECEIVED',seq,'Window fixture '||seq
        FROM generate_series(1,2500) seq`,[owner,conversation]);
      const window=(fromSeq:number,throughSeq:number)=>consolidateConversation(db,owner,{conversationId:conversation,fromSeq,throughSeq});
      await expect(window(200,100)).rejects.toMatchObject({code:"INVALID_CONSOLIDATION_RANGE"});
      const a=await window(1,1000),b=await window(1001,2000);
      expect(a).toMatchObject({sourceSeqStart:1,sourceSeqEnd:1000,messageCount:1000});
      expect(b).toMatchObject({sourceSeqStart:1001,sourceSeqEnd:2000,messageCount:1000});
      expect((await window(1001,2000)).id).toBe(b.id);
      const c=await window(2001,2500);
      expect(c).toMatchObject({sourceSeqStart:2001,sourceSeqEnd:2500,messageCount:500});
      const {rows:[count]}=await db.query<{covered:number;unique_count:number}>(`
        SELECT count(*)::int covered,count(DISTINCT msg)::int unique_count FROM context_summaries cs
        CROSS JOIN LATERAL jsonb_array_elements_text(cs.source_manifest->'messageIds') msg
        WHERE cs.user_id=$1 AND cs.conversation_id=$2 AND cs.valid`,[owner,conversation]);
      expect(count).toEqual({covered:2500,unique_count:2500});
      expect(a.content).toContain("Bounded digest:");
    }finally{await db.end();}
  },20000);
  it("writes summary + audit event, is idempotent, and dies on revision",async()=>{
    const db=new Pg({connectionString:uri});
    try{
      const {id:owner,conversation}=await seedUser(db);
      const first=await seedMessage(db,owner,conversation,1,"primeira nota de estudo");
      await seedMessage(db,owner,conversation,2,"segunda nota de estudo");
      const summary=await consolidateConversation(db,owner,{conversationId:conversation});
      expect(summary.messageCount).toBe(2);
      expect(summary.content).toContain("primeira nota");
      const again=await consolidateConversation(db,owner,{conversationId:conversation});
      expect(again.id).toBe(summary.id);
      const {rows:audit}=await db.query<{n:number}>("SELECT count(*)::int AS n FROM audit_events WHERE user_id=$1 AND event_type='MEMORY_CONSOLIDATED'",[owner]);
      expect(audit[0]?.n).toBe(1);
      // Correcting a covered message invalidates the summary atomically.
      await db.query("INSERT INTO tasks(user_id,conversation_id,source_message_id,kind,title,objective,acceptance,status) VALUES($1,$2,$3,'CHAT','Fixture','Fixture','{}','COMPLETED')",[owner,conversation,first]);
      const revise=makeChatRevision({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
      const res=await revise(new Request("https://aion.test/api/v1/chat/revisions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clientMessageId:randomUUID(),expectedVersion:1,text:"primeira nota corrigida"})}),first,"EDIT");
      expect(res.status).toBe(202);
      const all=await listConsolidations(db,owner,{conversationId:conversation,includeInvalid:true});
      expect(all.find(s=>s.id===summary.id)?.valid).toBe(false);
      expect(await listConsolidations(db,owner,{conversationId:conversation})).toEqual([]);
    }finally{await db.end();}
  });
});

describe.runIf(enabled)("shared context requires an explicit link (Fase 03)",()=>{
  it("defaults to isolation, flows only while linked, and records grant/revoke",async()=>{
    const db=new Pg({connectionString:uri});
    try{
      const {id:owner,conversation}=await seedUser(db);
      const {id:other}=await seedUser(db);
      const repo=projectRepository(db,owner);
      const a=(await repo.create({name:"Project A",slug:"ctx-alpha"}))!,b=(await repo.create({name:"Project B",slug:"ctx-beta"}))!;
      const foreign=(await projectRepository(db,other).create({name:"Foreign",slug:"ctx-foreign"}))!;
      // Confirmed project memory inside B, provenanced by an intact B message.
      const source=await seedMessage(db,owner,conversation,1,"o prazo do projeto beta é sexta",b.id);
      const memoryId=randomUUID();
      await db.query("INSERT INTO memories(id,user_id,project_id,category,type,status,content,source_kind,sensitivity,valid_from,last_confirmed_at) VALUES($1,$2,$3,'WORK','FACT','ACTIVE','Prazo do beta: sexta','OWNER_MESSAGE','NORMAL',clock_timestamp(),clock_timestamp())",[memoryId,owner,b.id]);
      await db.query("INSERT INTO memory_sources(user_id,memory_id,source_type,source_id,source_version) VALUES($1,$2,'MESSAGE',$3,'1')",[owner,memoryId,source]);
      // Default: isolated.
      expect((await readSharedContext(db,owner,{projectId:a.id})).memories).toEqual([]);
      // DENIED: foreign entities and foreign callers cannot create links.
      await expect(authorizeContextLink(db,owner,{projectId:a.id,entityType:"PROJECT",entityId:foreign.id}))
        .rejects.toMatchObject({code:"ENTITY_NOT_FOUND"});
      await expect(authorizeContextLink(db,other,{projectId:a.id,entityType:"PROJECT",entityId:b.id}))
        .rejects.toMatchObject({code:"PROJECT_NOT_FOUND"});
      // Grant: B's confirmed memory becomes visible inside A.
      const link=await authorizeContextLink(db,owner,{projectId:a.id,entityType:"PROJECT",entityId:b.id});
      const shared=await readSharedContext(db,owner,{projectId:a.id});
      expect(shared.memories.map(m=>m.id)).toEqual([memoryId]);
      expect(shared.memories[0]?.viaProjectId).toBe(b.id);
      expect((await listContextLinks(db,owner,{projectId:a.id})).length).toBe(1);
      // Revoke: isolation returns immediately.
      expect(await revokeContextLink(db,owner,{projectId:a.id,linkId:link.id})).toBe(true);
      expect((await readSharedContext(db,owner,{projectId:a.id})).memories).toEqual([]);
      const {rows:audit}=await db.query<{event_type:string}>("SELECT event_type FROM audit_events WHERE user_id=$1 AND resource_type='PROJECT_CONTEXT_LINK' ORDER BY occurred_at",[owner]);
      expect(audit.map(r=>r.event_type)).toEqual(["CONTEXT_LINK_GRANTED","CONTEXT_LINK_REVOKED"]);
    }finally{await db.end();}
  });
});

describe.runIf(enabled)("project artifact recovery (Fase 03)",()=>{
  it("returns provenance and reopens project text only for the owning active project",async()=>{
    const db=new Pg({connectionString:uri});
    const data=new Map<string,ArrayBuffer>();
    const driver={get:async(k:string)=>data.get(k)??null,set:async(k:string,v:ArrayBuffer)=>{if(data.has(k))return {modified:false};data.set(k,v);return {modified:true};}};
    const policy={partBytes:64,maxUploadBytes:100000,ownerQuotaBytes:200000,ttlSeconds:3600};
    try{
      const {id:owner}=await seedUser(db);
      const {id:other}=await seedUser(db);
      const repo=projectRepository(db,owner);
      const a=(await repo.create({name:"Project A",slug:"art-alpha"}))!,b=(await repo.create({name:"Project B",slug:"art-beta"}))!;
      const uploads=new UploadService(db,new PrivateObjectStore(driver,policy.partBytes),policy);
      const content=bytes("relatório histórico do projeto");
      const up=await uploads.create(owner,{displayName:"relatorio.txt",mimeType:"text/plain",expectedBytes:content.length,sha256:hash(content),purpose:"CHAT_TEXT"});
      for(let n=1;n<=up.partCount;n++){const p=content.slice((n-1)*policy.partBytes,n*policy.partBytes);await uploads.put(owner,up.uploadId,n,p,hash(p));}
      expect((await uploads.complete(owner,up.uploadId)).status).toBe("READY");
      await db.query("UPDATE artifacts SET project_id=$2 WHERE user_id=$1 AND id=$3",[owner,a.id,up.artifactId]);
      const link=await readProjectArtifactLink(db,owner,{projectId:a.id,artifactId:up.artifactId});
      expect(link.currentVersion?.sha256).toBe(hash(content));
      expect(link.uploadId).toBe(up.uploadId);
      // DENIED: sibling project and foreign owner see nothing.
      await expect(readProjectArtifactLink(db,owner,{projectId:b.id,artifactId:up.artifactId})).rejects.toMatchObject({code:"ARTIFACT_NOT_FOUND"});
      await expect(readProjectArtifactLink(db,other,{projectId:a.id,artifactId:up.artifactId})).rejects.toMatchObject({code:"PROJECT_NOT_FOUND"});
      const opened=await openProjectArtifactText(db,uploads,owner,{projectId:a.id,artifactId:up.artifactId});
      expect(await new Response(opened.stream).text()).toBe("relatório histórico do projeto");
      await expect(openProjectArtifactText(db,uploads,owner,{projectId:b.id,artifactId:up.artifactId})).rejects.toMatchObject({code:"ARTIFACT_NOT_FOUND"});
    }finally{await db.end();}
  });
});
