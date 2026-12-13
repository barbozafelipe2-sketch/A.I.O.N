import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {projectRepository} from "../../src/server/projects/repository.js";
import {confirmProjectMemory,readProjectRecall} from "../../src/server/memory/project-recall.js";
import {createProjectMemoryHttp} from "../../netlify/functions/project-memory.js";
import {issueCsrfToken} from "../../src/server/auth/session.js";
import type {AuthedRequest} from "../../src/server/http/handler.js";
const enabled=process.env.AION_AUTH_DB_TEST==="1";
const uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==uri)throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};
describe.runIf(enabled)("project recall",()=>{
  it("returns only current confirmed project memory with versioned, same-owner source",async()=>{
    const db=new Pg({connectionString:uri}),owner=randomUUID(),other=randomUUID(),conversation=randomUUID(),
      right=randomUUID(),wrong=randomUUID();
    try{
      for(const id of [owner,other])await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Recall fixture','ACTIVE')",[id,id]);
      const repo=projectRepository(db,owner);
      const a=(await repo.create({name:"Project A",slug:"alpha"}))!,b=(await repo.create({name:"Project B",slug:"beta"}))!;
      await db.query("INSERT INTO conversations(id,user_id,kind) VALUES($1,$2,'MAIN')",[conversation,owner]);
      for(const [id,project,seq] of [[right,a.id,1],[wrong,b.id,2]] as const)
        await db.query("INSERT INTO messages(id,user_id,conversation_id,project_id,role,status,seq,content_text) VALUES($1,$2,$3,$4,'USER','RECEIVED',$5,'Synthetic source')",
          [id,owner,conversation,project,seq]);
      const seed=async({status="ACTIVE",sensitivity="NORMAL",source=right,version="1",confirmed=true}={})=>{
        const id=randomUUID();
        await db.query("INSERT INTO memories(id,user_id,project_id,category,type,status,content,source_kind,sensitivity,valid_from,last_confirmed_at) VALUES($1,$2,$3,'WORK','DECISION',$4,'Synthetic project decision','MESSAGE',$5,now(),CASE WHEN $6 THEN now() ELSE NULL END)",[id,owner,a.id,status,sensitivity,confirmed]);
        await db.query("INSERT INTO memory_sources(user_id,memory_id,source_type,source_id,source_version) VALUES($1,$2,'MESSAGE',$3,$4)",[owner,id,source,version]);
        return id;
      };
      const active=await seed();
      const staged=await seed({status:"CANDIDATE",confirmed:false});
      const wrongSource=await seed({status:"CANDIDATE",confirmed:false,source:wrong});
      await seed({sensitivity:"PRIVATE"});await seed({source:wrong});
      await seed({version:"2"});await seed({confirmed:false});
      expect(await readProjectRecall(db,owner,{projectId:a.id})).toEqual([{id:active,type:"DECISION",content:"Synthetic project decision",version:1,source_id:right,source_version:"1"}]);
      expect(await readProjectRecall(db,other,{projectId:a.id})).toEqual([]);
      expect(await readProjectRecall(db,owner,{projectId:b.id})).toEqual([]);
      const confirm={projectId:a.id,memoryId:staged,expectedVersion:1};
      expect(await confirmProjectMemory(db,other,confirm)).toBeNull();
      expect(await confirmProjectMemory(db,owner,{...confirm,memoryId:wrongSource})).toBeNull();
      const results=await Promise.all([confirmProjectMemory(db,owner,confirm),confirmProjectMemory(db,owner,confirm)]);
      expect(results.filter(Boolean)).toEqual([{id:staged,version:2}]);
      expect((await readProjectRecall(db,owner,{projectId:a.id})).map(x=>x.id).sort()).toEqual([active,staged].sort());
      const stagedHttp=await seed({status:"CANDIDATE",confirmed:false});
      const origin="https://fixture.invalid",secret="memory-fixture-secret",session="memory-fixture-session";
      const authenticate=async(req:Request)=>({authed:{rt:{authPool:db,config:{sessionSecret:secret}},
        principal:{userId:req.headers.get("x-owner")},session:{id:session}} as unknown as AuthedRequest});
      const api=createProjectMemoryHttp({enabled:()=>true,authenticate});
      const path=origin+"/api/v1/projects/"+a.id+"/memory";
      const post=(using:string,csrf:boolean)=>new Request(path+"/"+stagedHttp+"/confirm",{method:"POST",
        headers:{"x-owner":using,origin,"content-type":"application/json",
          ...(csrf?{"x-csrf-token":issueCsrfToken(secret,session)}:{})},body:JSON.stringify({expectedVersion:1})});
      expect((await createProjectMemoryHttp({enabled:()=>false,authenticate})(post(owner,true))).status).toBe(404);
      expect((await api(post(other,true))).status).toBe(404);
      expect((await api(post(owner,false))).status).toBe(403);
      expect((await api(post(owner,true))).status).toBe(200);
      expect((await api(post(owner,true))).status).toBe(409);
      expect(await (await api(new Request(path,{headers:{"x-owner":owner}}))).json()).toMatchObject({data:{items:expect.arrayContaining([expect.objectContaining({id:stagedHttp,version:2})])}});
      const stageBeforeEdit=await seed({status:"CANDIDATE",confirmed:false});
      await db.query("INSERT INTO messages(user_id,conversation_id,project_id,role,status,seq,content_text,revision_of_id) VALUES($1,$2,$3,'USER','RECEIVED',3,'Revised source',$4)",
        [owner,conversation,a.id,right]);
      expect(await readProjectRecall(db,owner,{projectId:a.id})).toEqual([]);
      expect(await confirmProjectMemory(db,owner,{projectId:a.id,memoryId:stageBeforeEdit,expectedVersion:1})).toBeNull();
      await repo.patch(a.id,{expectedVersion:1,fields:{status:"ARCHIVED"}});
      expect(await readProjectRecall(db,owner,{projectId:a.id})).toEqual([]);
    }finally{await db.end();}
  });
});
