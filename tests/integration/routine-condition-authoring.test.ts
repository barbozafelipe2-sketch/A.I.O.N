import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it,vi} from "vitest";
import {z} from "zod";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {createSession,InMemorySessionStore,issueCsrfToken} from "../../src/server/auth/session.js";
import {historyOperation,historyObjective,historyCriterion} from "../../src/server/routines/history-contract.js";
import routedHandler,{routineAuthoringHandler} from "../../netlify/functions/routine-manage.js";
import {revokeRoutine} from "../../src/server/routines/manage.js";

const fixture=vi.hoisted(()=>({runtime:{} as Record<string,unknown>}));
vi.mock("../../src/server/http/runtime.js",()=>({
  getRuntime:()=>fixture.runtime,
  RuntimeConfigError:class extends Error{},
  durableWiringPending:()=>false,
  lookupSessionUser:async(rt:{authPool:AuthPool},id:string)=>(await rt.authPool.query(
    "SELECT id,status FROM users WHERE id=$1",[id])).rows[0],
}));

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==uri) throw Error("DISPOSABLE_DB_REQUIRED");
const {Pool}=createRequire(import.meta.url)("pg") as {
  Pool:new(x:{connectionString:string})=>AuthPool&{end():Promise<void>}
};

const receipt=z.object({data:z.object({id:z.string().uuid(),version:z.number(),
  revisionId:z.string().uuid(),specHash:z.string()})});
const readReceipt=async(response:Response)=>receipt.parse(await response.json()).data;

describe.runIf(enabled)("private condition authoring",()=>{
  it("uses the real HTTP guard and commits only an explicitly consented exact owner condition",async()=>{
    const db=new Pool({connectionString:uri}),owner=randomUUID(),other=randomUUID();
    const sessions=new InMemorySessionStore(),secret="local-only-condition-authoring-secret";
    fixture.runtime={sessions,authPool:db,config:{sessionSecret:secret},logger:{info:()=>{},warn:()=>{},error:()=>{}}};
    const createActor=async(userId:string,now=Date.now())=>{
      const {cookie,session}=await createSession(sessions,{userId,now,secureSecret:secret});
      return {cookie:cookie.split(";")[0]!,csrf:issueCsrfToken(secret,session.id)};
    };
    const wrap=(path:string,method:string,payload:unknown,actor?:{cookie:string;csrf:string})=>new Request(
      "https://aion.test/api/v1/routines"+path,{method,headers:actor?{cookie:actor.cookie,"x-csrf-token":actor.csrf}:undefined,
        ...(method==="GET"?{}:{body:JSON.stringify(payload)})});
    try{
      const sourceSpec={kind:"ONCE",operation:historyOperation,objective:historyObjective,
        acceptanceCriteria:[historyCriterion],scope:{read:true}};
      const sources=[];
      for(const id of [owner,other]){
        const source=randomUUID();sources.push(source);
        await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$1::uuid::text,'Fixture','ACTIVE')",[id]);
        await db.query(`INSERT INTO routines(id,user_id,name,spec,timezone,late_policy,scope,budget_microusd)
          VALUES($1,$2,'Source',$3,'UTC','SKIP','{"read":true}',0)`,[source,id,sourceSpec]);
      }
      const [source,foreign]=sources as [string,string];
      const actor=await createActor(owner),neighbor=await createActor(other),stale=await createActor(owner,Date.now()-360_000);
      const privileged=routineAuthoringHandler({localConditions:true});
      const body={clientRequestId:randomUUID(),name:"Proof threshold",confirmScope:true,
        spec:{kind:"CONDITION",sourceRoutineId:source,threshold:2}};
      expect((await privileged(wrap("","POST",body))).status).toBe(401);
      expect((await privileged(wrap("","POST",body,{...actor,csrf:"incorrect"}))).status).toBe(403);
      expect((await routedHandler(wrap("","POST",body,actor))).status).toBe(400);
      expect((await privileged(wrap("","POST",{...body,spec:{...body.spec,sourceRoutineId:foreign}},actor))).status).toBe(409);
      expect((await privileged(wrap("","POST",{...body,spec:{...body.spec,scope:{write:true}}},actor))).status).toBe(400);
      const created=await privileged(wrap("","POST",body,actor));
      expect(created.status).toBe(200);
      const draft=await readReceipt(created);
      expect(await readReceipt(await privileged(wrap("","POST",body,actor)))).toEqual(draft);
      expect((await privileged(wrap("","POST",{...body,name:"Changed"},actor))).status).toBe(409);
      expect((await routedHandler(wrap("/"+draft.id,"GET",null,actor))).status).toBe(404);
      expect((await privileged(wrap("/"+draft.id,"GET",null,neighbor))).status).toBe(404);
      const approval={clientRequestId:randomUUID(),expectedVersion:draft.version,revisionId:draft.revisionId,
        specHash:draft.specHash,confirmScope:true,expiresAt:new Date(Date.now()+60_000).toISOString()};
      const path="/"+draft.id+"/approve";
      expect((await privileged(wrap(path,"POST",approval,stale))).status).toBe(403);
      expect((await privileged(wrap(path,"POST",approval,neighbor))).status).toBe(409);
      expect((await routedHandler(wrap(path,"POST",approval,actor))).status).toBe(409);
      expect((await privileged(wrap(path,"POST",{...approval,specHash:"0".repeat(64)},actor))).status).toBe(409);
      await db.query("UPDATE routines SET project_id=$2 WHERE id=$1",[source,randomUUID()]);
      expect((await privileged(wrap(path,"POST",approval,actor))).status).toBe(409);
      await db.query("UPDATE routines SET project_id=NULL WHERE id=$1",[source]);
      const approved=await privileged(wrap(path,"POST",approval,actor));
      expect(approved.status).toBe(200);
      const grant=await readReceipt(approved);
      expect(await readReceipt(await privileged(wrap(path,"POST",approval,actor)))).toEqual(grant);
      expect((await db.query(`SELECT r.enabled,r.next_due_at,r.spec,a.status,a.decided_by
        FROM routines r JOIN routine_versions v ON v.routine_id=r.id AND v.user_id=r.user_id
        JOIN approvals a ON a.id=v.approval_ref WHERE r.id=$1`,[draft.id])).rows).toEqual([{
        enabled:false,next_due_at:null,status:"APPROVED",decided_by:owner,
        spec:{kind:"CONDITION",enabled:true,budgetMicrousd:0,scope:{read:true},
          objective:"Record a local routine completion threshold",acceptanceCriteria:["Record one verified threshold transition"],
          condition:{source:"VERIFIED_SCHEDULED_COMPLETION_COUNT",routineId:source,operator:"GTE",threshold:2}},
      }]);
      const edited=await privileged(wrap("/"+draft.id,"PATCH",{...body,clientRequestId:randomUUID(),
        expectedVersion:grant.version,spec:{...body.spec,threshold:3}},actor));
      expect(edited.status).toBe(200);
      const next=await readReceipt(edited);
      expect(next.revisionId).not.toEqual(draft.revisionId);
      expect(await revokeRoutine(db,other,draft.id,next.version)).toBeNull();
      expect(await revokeRoutine(db,owner,draft.id,next.version)).toEqual({enabled:false,version:next.version+1});
      expect((await db.query("SELECT status FROM approvals WHERE user_id=$1",[owner])).rows).toEqual([{status:"REVOKED"}]);
      const scheduled={clientRequestId:randomUUID(),name:"Calendar still works",confirmScope:true,
        spec:{schedule:{kind:"ONCE",timezone:"UTC",schemaVersion:1,startAt:new Date(Date.now()+60_000).toISOString()},
          objective:"Ordinary task",acceptanceCriteria:["Reviewed"],scope:{read:true},latePolicy:"SKIP",maxLatenessSeconds:0}};
      const calendar=await routedHandler(wrap("","POST",scheduled,actor));
      expect(calendar.status).toBe(200);
      const calendarDraft=await readReceipt(calendar);
      expect((await routedHandler(wrap("/"+calendarDraft.id+"/approve","POST",{
        ...approval,clientRequestId:randomUUID(),expectedVersion:calendarDraft.version,
        revisionId:calendarDraft.revisionId,specHash:calendarDraft.specHash,
      },actor))).status).toBe(200);
    }finally{await db.end();}
  });
});
