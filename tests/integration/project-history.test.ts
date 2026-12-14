import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {fail,type AuthedRequest} from "../../src/server/http/handler.js";
import {projectRepository} from "../../src/server/projects/repository.js";
import {createProjectHistoryHttp} from "../../netlify/functions/project-history.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1",uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==uri)throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};

describe.runIf(enabled)("private project history HTTP",()=>{
  it("authorizes active ownership and keeps cursor, text and references isolated",async()=>{
    const db=new Pg({connectionString:uri}),owner=randomUUID(),other=randomUUID(),conversation=randomUUID();
    try{
      for(const id of [owner,other])await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Project history fixture','ACTIVE')",[id,id]);
      const repo=projectRepository(db,owner);
      const alpha=(await repo.create({name:"Alpha",slug:"alpha"}))!,beta=(await repo.create({name:"Beta",slug:"beta"}))!;
      await db.query("INSERT INTO conversations(id,user_id,kind) VALUES($1,$2,'MAIN')",[conversation,owner]);
      const seed=async(seq:number,projectId:string|null,text:string,contentRef:string|null=null,generationId:string|null=null)=>{
        await db.query("INSERT INTO messages(user_id,conversation_id,project_id,role,status,seq,content_text,content_ref,generation_id) VALUES($1,$2,$3,'USER','RECEIVED',$4,$5,$6,$7)",
          [owner,conversation,projectId,seq,text,contentRef,generationId]);
      };
      await seed(1,alpha.id,"oldest alpha");
      await seed(2,null,"main");
      await seed(3,beta.id,"beta");
      await seed(4,alpha.id,"middle alpha");
      await seed(5,alpha.id,"new alpha");
      await seed(6,alpha.id,"hidden attachment",randomUUID());
      await seed(7,alpha.id,"hidden segmented output",null,"generation-fixture");
      await seed(8,alpha.id,"x".repeat(4097));
      const authenticate=async(req:Request,requestId:string)=>{
        const using=req.headers.get("x-fixture-owner");
        return using?{authed:{rt:{authPool:db,config:{sessionSecret:"fixture-only-history-key"}},principal:{userId:using}} as unknown as AuthedRequest}:
          {response:fail(401,"UNAUTHENTICATED","session missing",false,requestId)};
      };
      const api=createProjectHistoryHttp({enabled:()=>true,authenticate});
      const send=(id:string,params="",using:string|null=owner,method="GET")=>new Request("https://aion.test/api/v1/projects/"+id+"/chat/history"+params,{method,headers:using?{"x-fixture-owner":using}:{}});
      expect((await createProjectHistoryHttp({enabled:()=>false,authenticate})(send(alpha.id))).status).toBe(404);
      expect((await api(send(alpha.id,"",null))).status).toBe(401);
      expect((await api(send(alpha.id,"",other))).status).toBe(404);
      expect((await api(send(alpha.id,"",owner,"POST"))).status).toBe(405);
      expect((await api(send(alpha.id,"?limit=1&limit=2"))).status).toBe(400);
      const first=await api(send(alpha.id,"?limit=2"));
      expect(first.status).toBe(200);expect(first.headers.get("cache-control")).toBe("private, no-store");
      const {data:firstPage}=await first.json() as {data:{items:{text:string}[];nextCursor:string}};
      expect(firstPage.items.map(m=>m.text)).toEqual(["middle alpha","new alpha"]);
      expect(firstPage.nextCursor).toMatch(/^[A-Za-z0-9_-]{48}$/);
      const next="?cursor="+firstPage.nextCursor;
      expect((await api(send(beta.id,next))).status).toBe(400);
      expect((await api(send(alpha.id,next,other))).status).toBe(400);
      const last=await api(send(alpha.id,next));
      expect(await last.json()).toMatchObject({data:{items:[{text:"oldest alpha"}],nextCursor:null}});
      // Keep the authenticated fixture principal unchanged to simulate a
      // session that resolved shortly before the account was disabled.
      await db.query("UPDATE users SET status='DISABLED' WHERE id=$1",[owner]);
      for(const params of ["",next]){
        const denied=await api(send(alpha.id,params));
        expect(denied.status).toBe(404);
        expect(await denied.text()).not.toMatch(/oldest alpha|middle alpha|new alpha/);
      }
      await db.query("UPDATE users SET status='ACTIVE' WHERE id=$1",[owner]);
      expect(await (await api(send(alpha.id,next))).json()).toMatchObject({data:{items:[{text:"oldest alpha"}],nextCursor:null}});
      await repo.patch(alpha.id,{expectedVersion:1,fields:{status:"ARCHIVED"}});
      expect((await api(send(alpha.id,next))).status).toBe(404);
    }finally{await db.end();}
  });
});
