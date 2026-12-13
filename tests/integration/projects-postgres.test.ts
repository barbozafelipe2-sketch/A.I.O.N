import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {projectRepository} from "../../src/server/projects/repository.js";
import {createProjectsHttp} from "../../netlify/functions/projects.js";
import {issueCsrfToken} from "../../src/server/auth/session.js";
import type {AuthedRequest} from "../../src/server/http/handler.js";
const enabled=process.env.AION_AUTH_DB_TEST==="1";
const uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==uri)throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};
describe.runIf(enabled)("Phase 03 project repository",()=>{
  it("keeps identical slugs separate, pages stably, archives and rejects stale or foreign writes",async()=>{
    const db=new Pg({connectionString:uri}),first=randomUUID(),second=randomUUID();
    try{
      for(const id of [first,second])await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Project fixture','ACTIVE')",[id,id]);
      const a=projectRepository(db,first),b=projectRepository(db,second);
      const raw={name:"First project",slug:"alpha",description:"Private description"};
      const a1=await a.create(raw),b1=await b.create(raw);
      expect(a1?.id).not.toBe(b1?.id);
      expect(await a.create(raw)).toBeNull();
      await a.create({name:"Next",slug:"beta"});
      const page=await a.list({limit:1,status:"ACTIVE"});
      expect(page.items.map(p=>p.slug)).toEqual(["alpha"]);
      expect(page.nextCursor).toBe("alpha");
      expect((await a.list({afterSlug:page.nextCursor})).items.map(p=>p.slug)).toEqual(["beta"]);
      expect(await b.get(a1!.id)).toBeNull();
      expect(await b.patch(a1!.id,{expectedVersion:1,fields:{status:"ARCHIVED"}})).toEqual({kind:"NOT_FOUND"});
      const attempts=await Promise.all([a.patch(a1!.id,{expectedVersion:1,fields:{status:"ARCHIVED",description:null}}),
        a.patch(a1!.id,{expectedVersion:1,fields:{status:"ARCHIVED",description:null}})]);
      expect(attempts.map(x=>x.kind).sort()).toEqual(["STALE","UPDATED"]);
      expect((await a.get(a1!.id))?.description).toBeNull();
      expect((await a.list({status:"ACTIVE"})).items.map(p=>p.slug)).toEqual(["beta"]);
      expect((await b.get(b1!.id))?.status).toBe("ACTIVE");
    }finally{await db.end();}
  });
  it("applies feature, authentication, CSRF, ownership and version checks at the project HTTP boundary",async()=>{
    const db=new Pg({connectionString:uri}),first=randomUUID(),second=randomUUID();
    const secret="synthetic-project-test",session="synthetic-session",origin="https://fixture.invalid";
    try{
      for(const id of [first,second])await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Project fixture','ACTIVE')",[id,id]);
      let authenticated=0;
      const authenticate:NonNullable<Parameters<typeof createProjectsHttp>[0]>["authenticate"]=async req=>{
        authenticated++;
        const userId=req.headers.get("x-fixture-user");
        if(!userId)return {response:new Response(null,{status:401})};
        return {authed:{rt:{authPool:db,config:{sessionSecret:secret}},principal:{userId},session:{id:session}} as unknown as AuthedRequest};
      };
      const handler=createProjectsHttp({enabled:()=>true,authenticate});
      const request=(suffix:string,method="GET",owner:string|null=first,body?:object,csrf=true)=>{
        const headers=new Headers({origin});
        if(owner)headers.set("x-fixture-user",owner);
        if(body)headers.set("content-type","application/json");
        if(csrf)headers.set("x-csrf-token",issueCsrfToken(secret,session));
        return new Request(origin+"/api/v1/projects"+suffix,{method,headers,...(body?{body:JSON.stringify(body)}:{})});
      };
      expect((await createProjectsHttp({enabled:()=>false,authenticate})(request(""))).status).toBe(404);
      expect(authenticated).toBe(0);
      expect((await handler(request("","GET",null))).status).toBe(401);
      const form={name:"Private workspace",slug:"fixture"};
      expect((await handler(request("","POST",first,form,false))).status).toBe(403);
      expect((await handler(request("","POST",first,{...form,description:"x".repeat(4200)}))).status).toBe(413);
      const created=await handler(request("","POST",first,form));
      expect(created.status).toBe(200);
      const {data:{id}}=await created.json() as {data:{id:string}};
      expect((await handler(request("/"+id,"GET",second))).status).toBe(404);
      expect((await handler(request("/"+id,"PATCH",second,{expectedVersion:1,fields:{name:"Other"}}))).status).toBe(404);
      expect((await handler(request("/"+id,"PATCH",first,{expectedVersion:2,fields:{name:"Stale"}}))).status).toBe(409);
      const conversation=randomUUID(),message=randomUUID();
      await db.query("INSERT INTO conversations(id,user_id,kind) VALUES($1,$2,'MAIN')",[conversation,first]);
      await db.query("INSERT INTO messages(id,user_id,conversation_id,project_id,role,status,seq,content_text) VALUES($1,$2,$3,$4,'USER','RECEIVED',1,'Preserve this fixture')",[message,first,conversation,id]);
      expect((await handler(request("/"+id,"PATCH",first,{expectedVersion:1,fields:{status:"ARCHIVED"}},false))).status).toBe(403);
      const archived=await handler(request("/"+id,"PATCH",first,{expectedVersion:1,fields:{status:"ARCHIVED"}}));
      expect(archived.status).toBe(200);
      expect(await archived.json()).toMatchObject({data:{id,status:"ARCHIVED",version:2}});
      const stored=await db.query("SELECT id,project_id,content_text FROM messages WHERE user_id=$1 AND id=$2",[first,message]);
      expect(stored.rows).toEqual([{id:message,project_id:id,content_text:"Preserve this fixture"}]);
      const list=await handler(request("?status=ACTIVE"));
      expect(await list.json()).toMatchObject({data:{items:[],nextCursor:null}});
    }finally{await db.end();}
  });
});
