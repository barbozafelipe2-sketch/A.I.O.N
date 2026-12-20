import {readPersonalRecall} from "../../src/server/memory/personal-memory.js";
import {recallMemories} from "../../src/server/skills/native-contracts.js";
import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it,vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {verifyAutomaticMessageSources} from "../../src/server/memory/automatic-message-policy.js";
import {buildChatContext} from "../../src/server/chat/context.js";
import {makeChatRevision} from "../../src/server/chat/revisions.js";
import {consolidateConversation} from "../../src/server/memory/consolidation.js";
import {selectSummaryRecall,verifySummaryRecall} from "../../src/server/memory/summary-recall.js";
import {changeProjectMemory,readProjectRecall,verifyProjectRecall} from "../../src/server/memory/project-recall.js";
import {projectRepository} from "../../src/server/projects/repository.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const disposable="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==disposable)throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};
const OLD="stale_amber_marker",CURRENT="corrected_cobalt_marker",OTHER="sibling_onyx_marker",FOREIGN="foreign_jasper_marker";

async function owner(db:Pool){
  const userId=randomUUID(),conversationId=randomUUID();
  await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Synthetic memory owner','ACTIVE')",[userId,userId]);
  await db.query("INSERT INTO conversations(id,user_id,kind) VALUES($1,$2,'MAIN')",[conversationId,userId]);
  return {userId,conversationId};
}
async function message(db:Pool,account:Awaited<ReturnType<typeof owner>>,project:string|null,seq:number,text:string){
  const id=randomUUID();
  await db.query("INSERT INTO messages(id,user_id,conversation_id,project_id,role,status,seq,content_text) VALUES($1,$2,$3,$4,'USER','RECEIVED',$5,$6)",
    [id,account.userId,account.conversationId,project,seq,text]);
  return id;
}
describe.runIf(enabled)("memory correction: actual composed chat context",()=>{
  it("ranks a relevant old project decision before newer unrelated memories",async()=>{
    const db=new Pg({connectionString:disposable});
    vi.stubEnv("AION_PROJECTS_ENABLED","1");
    vi.stubEnv("AION_PROJECT_MEMORY_ENABLED","1");
    try{
      const a=await owner(db),repo=projectRepository(db,a.userId);
      const p=(await repo.create({slug:"rank-project",name:"Project fixture"}))!;
      const other=(await repo.create({slug:"rank-other",name:"Other fixture"}))!;
      let seq=0;
      async function item(projectId:string,text:string,days:number,status="ACTIVE"){
        const source=await message(db,a,projectId,++seq,text),id=randomUUID();
        await db.query("INSERT INTO memories(id,user_id,project_id,category,type,status,content,source_kind,sensitivity,valid_from,last_confirmed_at) VALUES($1,$2,$3,'WORK','DECISION',$4,$5,'MESSAGE','NORMAL',now()-interval '100 days',now()-($6::int*interval '1 day'))",[id,a.userId,projectId,status,text,days]);
        await db.query("INSERT INTO memory_sources(user_id,memory_id,source_type,source_id,source_version) VALUES($1,$2,'MESSAGE',$3,'1')",[a.userId,id,source]);
        return id;
      }
      const old=await item(p.id,"Chicago launch venue",90);
      for(let i=0;i<7;i++)await item(p.id,"Unrelated fixture "+i,1);
      const foreign=await item(other.id,"Chicago launch venue",1);
      const revoked=await item(p.id,"Chicago launch venue",1,"REVOKED");
      const query="Chicago launch venue",options={projectId:p.id,limit:4};
      expect((await readProjectRecall(db,a.userId,options)).some(r=>r.id===old)).toBe(false);
      const ranked=await readProjectRecall(db,a.userId,options,undefined,query);
      expect(ranked[0]?.id).toBe(old);
      expect(ranked.some(r=>r.id===foreign||r.id===revoked)).toBe(false);
      expect((await readProjectRecall(db,a.userId,options,[old]))[0]?.id).toBe(old);
      expect(await readProjectRecall(db,a.userId,options,[foreign],query)).toEqual([]);
      const newest=await message(db,a,p.id,++seq,query);
      const context=await buildChatContext(db,{...a,projectId:p.id,sourceId:newest,sourceSeq:seq,text:query,contentRef:null,maxBytes:12000});
      expect(context).toMatchObject({kind:"READY",memorySources:expect.arrayContaining([expect.objectContaining({id:old})])});
      if(context.kind!=="READY")throw Error("CONTEXT_MISSING");
      expect(await verifyProjectRecall(db,a.userId,p.id,context.memorySources)).toBe(true);
      expect(await verifyProjectRecall(db,a.userId,other.id,context.memorySources)).toBe(false);
      await db.query("UPDATE memories SET status='REVOKED' WHERE user_id=$1 AND id=$2",[a.userId,old]);
      expect(await verifyProjectRecall(db,a.userId,p.id,context.memorySources)).toBe(false);
    }finally{vi.unstubAllEnvs();await db.end();}
  });
  it("uses the corrected project value without replaying its original or derived summary",async()=>{
    const db=new Pg({connectionString:disposable});
    vi.stubEnv("AION_PROJECTS_ENABLED","1");vi.stubEnv("AION_PROJECT_MEMORY_ENABLED","1");
    try{
      const a=await owner(db),project=(await projectRepository(db,a.userId).create({slug:"corrected-project",name:"Corrected project"}))!;
      const scope={...a,projectId:project.id};
      const src=await message(db,a,project.id,1,OLD);
      const reply=randomUUID(),mem=randomUUID();
      await db.query("INSERT INTO messages(id,user_id,conversation_id,project_id,reply_to_id,role,status,seq,content_text) VALUES($1,$2,$3,$4,$5,'ASSISTANT','COMPLETE',2,$6)",[reply,a.userId,a.conversationId,project.id,src,OLD]);
      await db.query("INSERT INTO memories(id,user_id,project_id,category,type,status,content,source_kind,sensitivity,valid_from,last_confirmed_at) VALUES($1,$2,$3,'WORK','DECISION','ACTIVE',$4,'MESSAGE','NORMAL',now(),now())",[mem,a.userId,project.id,OLD]);
      await db.query("INSERT INTO memory_sources(user_id,memory_id,source_type,source_id,source_version) VALUES($1,$2,'MESSAGE',$3,'1')",[a.userId,mem,src]);
      const summary=await consolidateConversation(db,a.userId,{conversationId:a.conversationId,projectId:project.id});
      const latest=await message(db,a,project.id,3,"What is the current decision?");
      const request={...scope,sourceId:latest,sourceSeq:3,text:"What is the current decision?",contentRef:null,maxBytes:12000};
      expect(await verifyAutomaticMessageSources(db,scope,[src,reply])).toBe(true);
      expect(await changeProjectMemory(db,a.userId,{projectId:project.id,memoryId:mem,expectedVersion:1,content:CURRENT})).toMatchObject({status:"ACTIVE",version:2});
      expect(await verifyAutomaticMessageSources(db,scope,[src,reply])).toBe(false);
      const context=await buildChatContext(db,request);
      expect(context).toMatchObject({kind:"READY",historyIds:[],memorySources:expect.arrayContaining([expect.objectContaining({id:mem,version:2})])});
      expect(JSON.stringify(context)).toContain(CURRENT);
      expect(JSON.stringify(context)).not.toContain(OLD);
      expect((await db.query("SELECT valid,content FROM context_summaries WHERE user_id=$1 AND id=$2",[a.userId,summary.id])).rows).toEqual([{valid:false,content:""}]);
      expect((await db.query("SELECT id FROM messages WHERE user_id=$1 AND id=ANY($2::uuid[])",[a.userId,[src,reply]])).rows).toHaveLength(2);
    }finally{vi.unstubAllEnvs();await db.end();}
  });
  it("suppresses a forgotten source and a direct reply but retains visible rows",async()=>{
    const db=new Pg({connectionString:disposable});
    try{
      const a=await owner(db),scoped={...a,projectId:null};
      const forgotten=await message(db,a,null,1,"Synthetic amber");
      const keep=await message(db,a,null,2,"Synthetic cobalt");
      const reply=randomUUID();
      await db.query("INSERT INTO messages(id,user_id,conversation_id,reply_to_id,role,status,seq,content_text) VALUES($1,$2,$3,$4,'ASSISTANT','COMPLETE',3,'Synthetic echo')",[reply,a.userId,a.conversationId,forgotten]);
      const latest=await message(db,a,null,4,"Current request");
      const request={...scoped,sourceId:latest,sourceSeq:4,text:"Current request",contentRef:null,maxBytes:12000};
      const memory=randomUUID();
      await db.query("INSERT INTO memories(id,user_id,category,type,status,content,source_kind,sensitivity,valid_from,last_confirmed_at) VALUES($1,$2,'WORK','DECISION','ACTIVE','Synthetic memory','MESSAGE','NORMAL',now(),now())",[memory,a.userId]);
      await db.query("INSERT INTO memory_sources(user_id,memory_id,source_type,source_id,source_version) VALUES($1,$2,'MESSAGE',$3,'1')",[a.userId,memory,forgotten]);
      const prior=await buildChatContext(db,request);
      expect(prior).toMatchObject({kind:"READY",historyIds:[forgotten,keep,reply]});
      await db.query("UPDATE memories SET status='DELETED' WHERE user_id=$1 AND id=$2",[a.userId,memory]);
      const after=await buildChatContext(db,request);
      expect(after).toMatchObject({kind:"READY",historyIds:[keep]});
      expect(await verifyAutomaticMessageSources(db,scoped,[forgotten,reply])).toBe(false);
      expect(await verifyAutomaticMessageSources(db,scoped,[keep,keep])).toBe(true);
      const visible=await db.query("SELECT id FROM messages WHERE user_id=$1 AND id=ANY($2::uuid[])",[a.userId,[forgotten,reply]]);
      expect(visible.rows).toHaveLength(2);
    } finally {await db.end();}
  });

  it("does not replay a superseded fact, its saved proof or another project's text",async()=>{
    vi.stubEnv("AION_PROJECTS_ENABLED","1");
    vi.stubEnv("AION_PROJECT_MEMORY_ENABLED","1");
    const db=new Pg({connectionString:disposable});
    try{
      const a=await owner(db),other=await owner(db);
      const repo=projectRepository(db,a.userId);
      const p=(await repo.create({slug:"memory-correction",name:"Correction fixture"}))!;
      const sibling=(await repo.create({slug:"memory-sibling",name:"Sibling fixture"}))!;
      const foreign=(await projectRepository(db,other.userId).create({slug:"memory-foreign",name:"Foreign fixture"}))!;
      const scoped={...a,projectId:p.id},siblingScope={...a,projectId:sibling.id};
      const old=await message(db,a,p.id,1,"fixtureanchor "+OLD);
      await message(db,a,sibling.id,2,"fixtureanchor "+OTHER);
      await message(db,other,foreign.id,1,"fixtureanchor "+FOREIGN);
      const summary=await consolidateConversation(db,a.userId,{conversationId:a.conversationId,projectId:p.id,throughSeq:1});
      await consolidateConversation(db,a.userId,{conversationId:a.conversationId,projectId:sibling.id,throughSeq:2});
      await consolidateConversation(db,other.userId,{conversationId:other.conversationId,projectId:foreign.id,throughSeq:1});
      const memoryId=randomUUID();
      await db.query("INSERT INTO memories(id,user_id,project_id,category,type,status,content,source_kind,sensitivity,valid_from,last_confirmed_at) VALUES($1,$2,$3,'WORK','DECISION','ACTIVE',$4,'MESSAGE','NORMAL',now(),now())",
        [memoryId,a.userId,p.id,"confirmed "+OLD]);
      await db.query("INSERT INTO memory_sources(user_id,memory_id,source_type,source_id,source_version) VALUES($1,$2,'MESSAGE',$3,'1')",[a.userId,memoryId,old]);
      const q="fixtureanchor [[summary:"+summary.id+"]]";
      const before=await message(db,a,p.id,3,q);
      const first=await buildChatContext(db,{...scoped,sourceId:before,sourceSeq:3,text:q,contentRef:null,maxBytes:12000,summaryRecall:true});
      expect(first.kind).toBe("READY");
      if(first.kind!=="READY")throw Error("MISSING_INITIAL_CONTEXT");
      expect(first.historyIds).toContain(old);
      expect(first.memorySources.map(v=>v.id)).toContain(memoryId);
      expect(first.summaryProofs.map(v=>v.id)).toEqual([summary.id]);
      expect(JSON.stringify(first.messages)).not.toContain(OTHER);
      expect(JSON.stringify(first.messages)).not.toContain(FOREIGN);
      expect(await verifySummaryRecall(db,scoped,first.summaryProofs)).toBe(true);
      expect(await verifySummaryRecall(db,siblingScope,first.summaryProofs)).toBe(false);

      await db.query("INSERT INTO tasks(user_id,conversation_id,project_id,source_message_id,kind,title,objective,acceptance,status) VALUES($1,$2,$3,$4,'CHAT','Fixture','Fixture','{}','COMPLETED')",
        [a.userId,a.conversationId,p.id,old]);
      const edit=makeChatRevision({pool:db,allowProjectChat:true,expectedProjectId:p.id,authenticate:async()=>({userId:a.userId,csrfValid:true})});
      const response=await edit(new Request("https://aion.test/api/v1/chat/messages/"+old+"/revisions",{
        method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({clientMessageId:randomUUID(),expectedVersion:1,text:"fixtureanchor "+CURRENT}),
      }),old,"EDIT");
      expect(response.status).toBe(202);
      const later=await message(db,a,p.id,5,q);
      const second=await buildChatContext(db,{...scoped,sourceId:later,sourceSeq:5,text:q,contentRef:null,maxBytes:12000,summaryRecall:true});
      expect(second.kind).toBe("READY");
      if(second.kind!=="READY")throw Error("MISSING_FINAL_CONTEXT");
      const payload=JSON.stringify(second.messages);
      expect(payload).toContain(CURRENT);
      for(const excluded of [OLD,OTHER,FOREIGN])expect(payload).not.toContain(excluded);
      expect(second.historyIds).not.toContain(old);
      expect(second.memorySources.map(v=>v.id)).not.toContain(memoryId);
      expect(second.summaryProofs).toEqual([]);
      expect(await selectSummaryRecall(db,scoped,5,q)).toEqual([]);
      expect(await verifySummaryRecall(db,scoped,first.summaryProofs)).toBe(false);
      await expect(buildChatContext(db,{...siblingScope,sourceId:later,sourceSeq:5,text:q,contentRef:null,maxBytes:12000,summaryRecall:true}))
        .rejects.toThrow("PROJECT_CONTEXT_NOT_FOUND");
    }finally{
      vi.unstubAllEnvs();
      await db.end();
    }
  });
});

describe.runIf(enabled)("personal retrieval in chat and approved skill reads",()=>{
  it("recovers an older decision outside the former 512-row shortlist and invalidates its exact proof after forgetting",async()=>{
    const db=new Pg({connectionString:disposable});
    try{
      const a=await owner(db),other=await owner(db);
      const src=await message(db,a,null,1,"Chicago venue");
      const ids=Array.from({length:520},()=>randomUUID());
      await db.query(`INSERT INTO memories(id,user_id,category,type,status,content,source_kind,sensitivity,valid_from,last_confirmed_at)
        SELECT id,$1,'PERSONAL','PREFERENCE','ACTIVE',CASE WHEN ord=1 THEN 'Chicago venue' ELSE 'Other fixture' END,
          'OWNER_MESSAGE','NORMAL',now()-interval '700 days',now()-((600-ord)::int*interval '1 day')
        FROM unnest($2::uuid[]) WITH ORDINALITY AS x(id,ord)`,[a.userId,ids]);
      await db.query(`INSERT INTO memory_sources(user_id,memory_id,source_type,source_id,source_version)
        SELECT $1,id,'MESSAGE',$3,'1' FROM unnest($2::uuid[]) AS x(id)`,[a.userId,ids,src]);
      const pin={pinnedIds:[ids[0]!],lock:true};
      expect((await readPersonalRecall(db,a.userId,{limit:50})).some(m=>m.id===ids[0])).toBe(false);
      const text="Which Chicago venue?",sourceId=await message(db,a,null,2,text);
      const context=await buildChatContext(db,{...a,projectId:null,personalRecall:true,sourceId,sourceSeq:2,text,contentRef:null,maxBytes:12000});
      expect(context).toMatchObject({kind:"READY",memorySources:expect.arrayContaining([expect.objectContaining({id:ids[0],personal:true})])});
      expect(await readPersonalRecall(db,other.userId,pin)).toEqual([]);
      expect(await readPersonalRecall(db,a.userId,{...pin,linkedToProject:randomUUID()})).toEqual([]);
      expect(await readPersonalRecall(db,a.userId,pin)).toHaveLength(1);
      const skill=()=>recallMemories(db,a.userId,{query:"Chicago",limit:4});
      expect((await skill()).results).toHaveLength(1);
      await db.query("UPDATE memories SET status='DELETED' WHERE user_id=$1 AND id=$2",[a.userId,ids[0]]);
      expect(await readPersonalRecall(db,a.userId,pin)).toEqual([]);
      expect((await skill()).results).toEqual([]);
    }finally{await db.end();}
  });
});
