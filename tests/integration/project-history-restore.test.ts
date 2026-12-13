import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describe,expect,it} from "vitest";
import {createProjectHistoryHttp} from "../../netlify/functions/project-history.js";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {fail,type AuthedRequest} from "../../src/server/http/handler.js";
import {projectRepository} from "../../src/server/projects/repository.js";

const enabled=process.env.AION_PROJECT_RESTORE_FIXTURE==="1",uri=process.env.DATABASE_URL??"";
const guard=/^postgres:\/\/postgres:([a-f0-9]{48})@127\.0\.0\.1:(\d{4,5})\/aion_mission_smoke$/;
const target=guard.exec(uri);
if(enabled&&(!target||process.env.AION_AUTH_DB_TEST!=="1"))throw Error("DISPOSABLE_RESTORE_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>Pool};

function history(db:Pool){
  return createProjectHistoryHttp({enabled:()=>true,authenticate:async(req,requestId)=>{
    const userId=req.headers.get("x-synthetic-account");
    return userId?{authed:{rt:{authPool:db,config:{sessionSecret:"synthetic-restore-session-key"}},principal:{userId}} as unknown as AuthedRequest}:
      {response:fail(401,"UNAUTHENTICATED","session missing",false,requestId)};
  }});
}
type Snapshot={projectId:string;items:{id:string;seq:number;text:string}[];nextCursor:string|null};
describe.runIf(enabled)("Phase 03 synthetic project history logical restore",()=>{
  it("restores the exact scoped pages and archive state without restoring access across accounts",async()=>{
    const source=new Pg({connectionString:uri});
    const owner=randomUUID(),other=randomUUID(),conversation=randomUUID();
    const dir=mkdtempSync(join(tmpdir(),"aion-project-restore-"));
    let restored:Pool|undefined;
    try{
      for(const id of [owner,other])await source.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Synthetic restore','ACTIVE')",[id,id]);
      const repo=projectRepository(source,owner);
      const active=(await repo.create({name:"Restoration active project",slug:"restore-active"}))!;
      const archived=(await repo.create({name:"Restoration archived project",slug:"restore-archived"}))!;
      await source.query("INSERT INTO conversations(id,user_id,kind) VALUES($1,$2,'MAIN')",[conversation,owner]);
      for(const [seq,project,label] of [[1,active.id,"older São Paulo"],[2,null,"main-only fixture"],[3,archived.id,"archived-only fixture"],[4,active.id,"newer synthetic fixture"]] as const)
        await source.query("INSERT INTO messages(user_id,conversation_id,project_id,role,status,seq,content_text) VALUES($1,$2,$3,'USER','RECEIVED',$4,$5)",[owner,conversation,project,seq,label]);
      expect((await repo.patch(archived.id,{expectedVersion:1,fields:{status:"ARCHIVED"}})).kind).toBe("UPDATED");

      const request=(project:string,userId=owner,search="?limit=1")=>new Request("https://fixture.invalid/api/v1/projects/"+project+"/chat/history"+search,{headers:{"x-synthetic-account":userId}});
      const sourceRead=history(source);
      const snapshot=async(read:ReturnType<typeof history>,req:Request)=>{
        const result=await read(req);
        expect(result.status).toBe(200);
        return (await result.json() as {data:Snapshot}).data;
      };
      const page=await snapshot(sourceRead,request(active.id));
      expect(page.items.map(m=>m.text)).toEqual(["newer synthetic fixture"]);
      expect(page.nextCursor).not.toBeNull();
      const cursor="?cursor="+page.nextCursor;
      const older=await snapshot(sourceRead,request(active.id,owner,cursor));
      expect(older.items.map(m=>m.text)).toEqual(["older São Paulo"]);

      const file=join(dir,"synthetic-projects.pgdump");
      const [,password,port]=target!;
      const args=["-h","127.0.0.1","-p",port!,"-U","postgres"];
      const env={PATH:process.env.PATH,PGPASSWORD:password,PGCONNECT_TIMEOUT:"3"};
      const run=(bin:string,argv:string[])=>execFileSync(bin,[...args,...argv],{env,timeout:15000,stdio:"pipe"});
      run("pg_dump",["--format=custom","--no-owner","--no-privileges","--file",file,"aion_mission_smoke"]);
      run("createdb",["aion_project_restore"]);
      run("pg_restore",["--exit-on-error","--no-owner","--no-privileges","--dbname","aion_project_restore",file]);
      restored=new Pg({connectionString:uri.replace(/aion_mission_smoke$/,"aion_project_restore")});
      const read=history(restored);
      expect(await snapshot(read,request(active.id))).toEqual(page);
      expect(await snapshot(read,request(active.id,owner,cursor))).toEqual(older);
      expect((await read(request(active.id,other))).status).toBe(404);
      expect((await read(request(archived.id))).status).toBe(404);
      const stored=await restored.query<{content_text:string}>("SELECT content_text FROM messages WHERE user_id=$1 AND project_id=$2",[owner,archived.id]);
      expect(stored.rows).toEqual([{content_text:"archived-only fixture"}]);
    }finally{
      await Promise.all([source.end(),restored?.end()]);
      rmSync(dir,{recursive:true,force:true});
    }
  },45000);
});
