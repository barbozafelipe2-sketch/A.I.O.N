import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {projectRepository} from "../../src/server/projects/repository.js";
import {admitProjectLab,consumeProjectLab} from "../../src/server/chat/project-lab.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1",uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==uri)throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};
describe.runIf(enabled)("project chat local PostgreSQL slice",()=>{
  it("admits and commits exactly once against the immutable owned project scope",async()=>{
    const db=new Pg({connectionString:uri}),restarted=new Pg({connectionString:uri}),owner=randomUUID(),other=randomUUID();
    try{
      for(const id of [owner,other])await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Project lab','ACTIVE')",[id,id]);
      const repo=projectRepository(db,owner);
      const a=(await repo.create({name:"Alpha",slug:"alpha"}))!,b=(await repo.create({name:"Beta",slug:"beta"}))!;
      const request={ownerId:owner,projectId:a.id,requestId:randomUUID(),text:"Synthetic trace"};
      expect(await admitProjectLab(db,{...request,ownerId:other})).toEqual({kind:"NOT_FOUND"});
      const [result,again]=await Promise.all([admitProjectLab(db,request),admitProjectLab(restarted,request)]);
      expect(again).toEqual(result);
      if(result.kind!=="ACCEPTED")throw Error("EXPECTED_ADMISSION");
      expect(await admitProjectLab(db,{...request,projectId:b.id})).toEqual({kind:"CONFLICT"});
      expect(await admitProjectLab(db,{...request,text:"Changed"})).toEqual({kind:"CONFLICT"});
      const consume={ownerId:owner,projectId:a.id,taskId:result.receipt.taskId};
      expect(await consumeProjectLab(db,{...consume,projectId:b.id})).toEqual({kind:"NOT_FOUND"});
      expect(await consumeProjectLab(db,{...consume,ownerId:other})).toEqual({kind:"NOT_FOUND"});
      await db.query("UPDATE tasks SET project_id=$2 WHERE id=$1",[consume.taskId,b.id]);
      expect(await consumeProjectLab(db,{...consume,projectId:b.id})).toEqual({kind:"NOT_FOUND"});
      await db.query("UPDATE tasks SET project_id=$2 WHERE id=$1",[consume.taskId,a.id]);
      const [x,y]=await Promise.all([consumeProjectLab(db,consume),consumeProjectLab(restarted,consume)]);
      expect(x).toMatchObject({kind:"COMPLETED"});expect(x).toEqual(y);
      const {rows}=await db.query<{project_id:string;role:string}>("SELECT project_id,role FROM messages WHERE user_id=$1 ORDER BY seq",[owner]);
      expect(rows).toEqual([{project_id:a.id,role:"USER"},{project_id:a.id,role:"ASSISTANT"}]);
      const proof=await db.query("SELECT t.project_id,m.project_id AS result_project, m.reply_to_id, t.source_message_id, (SELECT count(*)::int FROM outbox WHERE user_id=t.user_id) AS wakes FROM tasks t JOIN messages m ON m.user_id=t.user_id AND m.id::text=t.result_ref WHERE t.user_id=$1 AND t.id=$2",[owner,consume.taskId]);
      expect(proof.rows).toEqual([{project_id:a.id,result_project:a.id,reply_to_id:result.receipt.messageId,source_message_id:result.receipt.messageId,wakes:0}]);
      const next=await admitProjectLab(db,{...request,requestId:randomUUID()});
      if(next.kind!=="ACCEPTED")throw Error("EXPECTED_ADMISSION");
      await repo.patch(a.id,{expectedVersion:1,fields:{status:"ARCHIVED"}});
      expect(await consumeProjectLab(db,{...consume,taskId:next.receipt.taskId})).toEqual({kind:"NOT_FOUND"});
      expect(await admitProjectLab(db,request)).toEqual({kind:"NOT_FOUND"});
    }finally{await Promise.all([db.end(),restarted.end()]);}
  });
});
