import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it,vi} from "vitest";
import {z} from "zod";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {createSession,InMemorySessionStore,issueCsrfToken} from "../../src/server/auth/session.js";
import {historyOperation,historyObjective,historyCriterion} from "../../src/server/routines/history-contract.js";
import routedAuthor,{routineAuthoringHandler} from "../../netlify/functions/routine-manage.js";
import routedControl,{routineControlHandler} from "../../netlify/functions/routine-control.js";
import {requestManual} from "../../src/server/routines/claim-due.js";
import {runLocalTick} from "../../src/server/routines/tick.js";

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

describe.runIf(enabled)("private coalescing authoring",()=>{
  it("gates creation, reapproval and activation, then completes one exact grouped receipt",async()=>{
    const db=new Pool({connectionString:uri}),owner=randomUUID(),other=randomUUID();
    const sessions=new InMemorySessionStore(),secret="local-only-coalescing-authoring-secret";
    fixture.runtime={sessions,authPool:db,config:{sessionSecret:secret}};
    const createActor=async(userId:string,now=Date.now())=>{
      const {cookie,session}=await createSession(sessions,{userId,now,authenticatedAt:now,secureSecret:secret});
      return {cookie:cookie.split(";")[0]!,csrf:issueCsrfToken(secret,session.id)};
    };
    const request=(path:string,method:string,payload:unknown,actor:{cookie:string;csrf:string})=>new Request(
      "https://aion.test/api/v1/routines"+path,{method,headers:{cookie:actor.cookie,"x-csrf-token":actor.csrf},
        ...(method==="GET"?{}:{body:JSON.stringify(payload)})});
    try{
      for(const id of [owner,other]){
        await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$1::uuid::text,'Fixture','ACTIVE')",[id]);
        await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES($1,true,'fixture')",[id]);
      }
      const actor=await createActor(owner),neighbor=await createActor(other),stale=await createActor(owner,Date.now()-360_000);
      const author=routineAuthoringHandler({localCoalescing:true,localCoalescingActivation:true});
      const control=routineControlHandler({localCoalescing:true});
      const startAt=new Date(Date.now()-150_000).toISOString();
      const body={clientRequestId:randomUUID(),name:"Grouped history",confirmScope:true,
        spec:{schedule:{schemaVersion:1,kind:"INTERVAL",timezone:"UTC",startAt,intervalMinutes:1},
          operation:historyOperation,objective:historyObjective,acceptanceCriteria:[historyCriterion],
          scope:{read:true},latePolicy:"COALESCE",maxLatenessSeconds:600}};
      expect(await (await author(request("","GET",null,actor))).json()).toMatchObject({
        data:{coalescingAuthoringAvailable:true,coalescingActivationAvailable:true}});
      expect(await (await routedAuthor(request("","GET",null,actor))).json()).not.toMatchObject({
        data:{coalescingAuthoringAvailable:true}});
      expect((await routedAuthor(request("","POST",body,actor))).status).toBe(400);
      expect((await author(request("","POST",body,{...actor,csrf:"incorrect"}))).status).toBe(403);
      for(const change of [{maxCatchUp:1},{scope:{read:true,write:true}},{objective:"Wrong"},{budgetMicrousd:1}]){
        expect((await author(request("","POST",{...body,spec:{...body.spec,...change}},actor))).status).toBe(400);
      }
      const draft=await readReceipt(await author(request("","POST",body,actor)));
      expect(await readReceipt(await author(request("","POST",body,actor)))).toEqual(draft);
      expect((await author(request("","POST",{...body,name:"Changed"},actor))).status).toBe(409);
      const path="/"+draft.id;
      expect((await routedAuthor(request(path,"GET",null,actor))).status).toBe(404);
      expect((await author(request(path,"GET",null,neighbor))).status).toBe(404);
      const edit={...body,clientRequestId:randomUUID(),expectedVersion:draft.version,name:"Grouped history v2"};
      expect((await routedAuthor(request(path,"PATCH",{...edit,spec:{...edit.spec,latePolicy:"SKIP"}},actor))).status).toBe(409);
      const revision=await readReceipt(await author(request(path,"PATCH",edit,actor)));
      expect(revision.revisionId).not.toEqual(draft.revisionId);
      const approve={clientRequestId:randomUUID(),expectedVersion:revision.version,revisionId:revision.revisionId,
        specHash:revision.specHash,confirmScope:true,expiresAt:new Date(Date.now()+60_000).toISOString()};
      expect((await author(request(path+"/approve","POST",approve,stale))).status).toBe(403);
      expect((await author(request(path+"/approve","POST",approve,neighbor))).status).toBe(409);
      expect((await author(request(path+"/approve","POST",{...approve,specHash:draft.specHash,revisionId:draft.revisionId},actor))).status).toBe(409);
      expect((await routedAuthor(request(path+"/approve","POST",approve,actor))).status).toBe(409);
      const approved=await readReceipt(await author(request(path+"/approve","POST",approve,actor)));
      expect(await readReceipt(await author(request(path+"/approve","POST",approve,actor)))).toEqual(approved);
      expect((await db.query("SELECT enabled FROM routines WHERE id=$1",[draft.id])).rows).toEqual([{enabled:false}]);
      const enableBody={expectedVersion:approved.version};
      expect((await routedControl(request(path+"/enable","POST",enableBody,actor))).status).toBe(409);
      expect((await control(request(path+"/enable","POST",enableBody,stale))).status).toBe(403);
      expect((await control(request(path+"/enable","POST",enableBody,actor))).status).toBe(200);
      expect(await requestManual(db,owner,draft.id,randomUUID(),approved.version+1)).toBeNull();
      // Simulate a persisted cursor from before an outage without mutating the
      // signed calendar, grant, database clock, or production scheduler.
      await db.query("UPDATE routines SET next_due_at=$2 WHERE id=$1",[draft.id,startAt]);
      await runLocalTick(db,owner,{routines:true,missions:false});
      expect((await db.query("SELECT id FROM occurrences WHERE routine_id=$1",[draft.id])).rows).toHaveLength(0);
      const tick=()=>runLocalTick(db,owner,{routines:false,missions:false,localCoalescing:true});
      expect(await tick()).toMatchObject({queued:1,failed:0});
      expect(await tick()).toMatchObject({queued:0,failed:0});
      const result=await db.query(`SELECT o.status,b.delivery_count,
        jsonb_array_length(b.payload->'projection'->'coveredTimeIdentities') AS covered,
        e.event_type FROM occurrences o JOIN tasks t ON t.id=o.task_id AND t.user_id=o.user_id
        JOIN outbox b ON b.aggregate_id=t.id AND b.user_id=t.user_id AND b.event_key=o.occurrence_key
        JOIN audit_events e ON e.id::text=t.result_ref AND e.user_id=t.user_id
        WHERE o.routine_id=$1 AND o.occurrence_kind='COALESCED' AND b.published_at IS NOT NULL`,[draft.id]);
      expect(result.rows).toEqual([{status:"COMPLETED",delivery_count:1,covered:3,event_type:"ROUTINE_COUNT_RESULT"}]);
      expect((await db.query("SELECT count(*)::int FROM occurrences WHERE routine_id=$1 AND status='COVERED'",[draft.id])).rows)
        .toEqual([{count:3}]);
    }finally{await db.end();}
  });
});
