import {createHash,randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {projectRepository} from "../../src/server/projects/repository.js";
import {buildChatContext} from "../../src/server/chat/context.js";
import {makeChatHistory} from "../../src/server/chat/history.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {readChatSegments} from "../../src/server/chat/segments.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==uri)throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};

describe.runIf(enabled)("project boundaries in the existing chat",()=>{
  it("separates two project histories from Main, including supersession and continuation",async()=>{
    const db=new Pg({connectionString:uri}),owner=randomUUID(),conversation=randomUUID();
    try{
      await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Chat scope fixture','ACTIVE')",[owner,owner]);
      const repo=projectRepository(db,owner);
      const a=(await repo.create({name:"Project A",slug:"alpha"}))!,b=(await repo.create({name:"Project B",slug:"beta"}))!;
      await db.query("INSERT INTO conversations(id,user_id,kind) VALUES($1,$2,'MAIN')",[conversation,owner]);
      const seed=async(seq:number,projectId:string|null,text:string,role="USER",revision:string|null=null,reply:string|null=null)=>{
        const id=randomUUID();
        await db.query("INSERT INTO messages(id,user_id,conversation_id,project_id,role,status,seq,content_text,revision_of_id,reply_to_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [id,owner,conversation,projectId,role,role==="USER"?"RECEIVED":"COMPLETE",seq,text,revision,reply]);
        return id;
      };
      const main=await seed(1,null,"MAIN prior");
      const pa=await seed(2,a.id,"ALPHA prior","USER",main);
      await seed(3,b.id,"BETA prior");
      const mainCurrent=await seed(4,null,"MAIN current");
      const alphaCurrent=await seed(5,a.id,"ALPHA current");
      const badContinuation=await seed(6,a.id,"ALPHA answer","ASSISTANT",null,mainCurrent);
      const segment="Private alpha segment";
      await db.query("UPDATE messages SET generation_id=$2 WHERE id=$1",[badContinuation,"alpha-generation"]);
      await db.query("INSERT INTO message_segments(user_id,message_id,segment_no,content_text,sha256) VALUES($1,$2,1,$3,$4)",[owner,badContinuation,segment,createHash("sha256").update(segment).digest("hex")]);
      const context={userId:owner,conversationId:conversation,sourceId:mainCurrent,sourceSeq:4,text:"MAIN current",contentRef:null,maxBytes:8192};
      expect(await buildChatContext(db,context)).toMatchObject({kind:"READY",historyIds:[main]});
      expect(await buildChatContext(db,{...context,sourceId:alphaCurrent,sourceSeq:5,text:"ALPHA current",projectId:a.id})).toMatchObject({kind:"READY",historyIds:[pa]});
      await expect(buildChatContext(db,{...context,projectId:a.id})).rejects.toThrow("PROJECT_CONTEXT_NOT_FOUND");
      await expect(buildChatContext(db,{...context,continuationMessageId:badContinuation})).rejects.toThrow("CONTINUATION_SEGMENTS_MISSING");
      expect(await readChatSegments(db,{userId:owner,messageId:badContinuation,generationId:"alpha-generation",after:0,limit:1})).toEqual({kind:"NOT_FOUND"});
      const history=makeChatHistory({db,cursorKey:Buffer.alloc(32,7),authenticate:async()=>({userId:owner})});
      const res=await history(new Request("https://aion.test/api/v1/chat/messages"));
      expect(res.status).toBe(200);
      expect((await res.json() as {messages:{id:string;superseded:boolean}[]}).messages.map(m=>[m.id,m.superseded])).toEqual([[main,false],[mainCurrent,false]]);
      const admit=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
      // Project admission is open (Fase 03): an owned ACTIVE project
      // accepts the turn and binds it to the project scope.
      const accepted=await admit(new Request("https://aion.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clientMessageId:randomUUID(),projectId:a.id,text:"Project admission"})}));
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toMatchObject({status:"QUEUED",projectId:a.id});
      await repo.patch(a.id,{expectedVersion:1,fields:{status:"ARCHIVED"}});
      // After archiving, the same admission is a plain NOT_FOUND: the
      // project scope closes with the project lifecycle.
      const closed=await admit(new Request("https://aion.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clientMessageId:randomUUID(),projectId:a.id,text:"Still closed"})}));
      expect(closed.status).toBe(404);
      await expect(buildChatContext(db,{...context,sourceId:alphaCurrent,sourceSeq:5,projectId:a.id})).rejects.toThrow("PROJECT_CONTEXT_NOT_FOUND");
    }finally{await db.end();}
  });
});
