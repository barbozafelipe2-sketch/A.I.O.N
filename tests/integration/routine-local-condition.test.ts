import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthClient, AuthPool } from "../../src/server/auth/identity.js";
import { claimLocalCondition } from "../../src/server/routines/claim-local-condition.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const url=process.env.DATABASE_URL;
if(enabled && url!=="postgres://postgres:ci-password@localhost:5432/aion_ci")
  throw Error("DISPOSABLE_DB_REQUIRED");
const {Pool}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString?:string})=>AuthPool & {end():Promise<void>}};
const db=new Pool({connectionString:url});
const id=()=>randomUUID();

async function setup(){
  const owner=id(),other=id(),source=id(),routine=id(),revision=id(),sourceRev=id(),approval=id(),activation=id();
  for(const user of [owner,other]){
    await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$1::uuid::text,'Fixture','ACTIVE')",[user]);
    await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES($1,true,'fixture')",[user]);
  }
  const spec={kind:"CONDITION",enabled:true,budgetMicrousd:0,scope:{read:true},
    objective:"Record a local routine completion threshold",acceptanceCriteria:["Record one verified threshold transition"],
    condition:{source:"VERIFIED_SCHEDULED_COMPLETION_COUNT",routineId:source,operator:"GTE",threshold:1}};
  async function insertRoutine(routineId:string,version:string,data:Record<string,unknown>,approvalId:string|null) {
    await db.query(`INSERT INTO routines(id,user_id,name,spec,timezone,enabled,late_policy,scope,budget_microusd)
      VALUES($1,$2,'Fixture',$3,'UTC',true,'SKIP','{"read":true}',0)`,[routineId,owner,data]);
    await db.query(`INSERT INTO routine_versions(id,user_id,routine_id,version_no,spec_hash,spec,scope_snapshot,approval_ref)
      SELECT $2,user_id,id,schedule_version,encode(sha256(convert_to(spec::text,'UTF8')),'hex'),spec,scope,$3
      FROM routines WHERE id=$1`,[routineId,version,approvalId]);
  }
  await insertRoutine(source,sourceRev,{kind:"ONCE"},null);
  await insertRoutine(routine,revision,spec,approval);
  await db.query("INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,status) VALUES($1,$2,'TEST','Activation','Fixture','[]','COMPLETED')",[activation,owner]);
  await db.query(`INSERT INTO approvals(id,user_id,task_id,action,resource,params_hash,max_cost_microusd,
    consumed_cost_microusd,nonce_hash,status,expires_at,approved_at)
    SELECT approval_ref,user_id,$2,'ROUTINE_ACTIVATE',id::text,spec_hash,0,0,$3,'APPROVED',now()+interval '1 hour',now()
    FROM routine_versions WHERE id=$1`,[revision,activation,id()]);
  async function addCompletion(verified:boolean){
    const task=id(),occurrence=id(),receipt=id();
    await db.query(`INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,status,result_ref)
      VALUES($1,$2,'ROUTINE_OCCURRENCE','Fixture','Fixture','[]','COMPLETED',$3)`,[task,owner,receipt]);
    await db.query(`INSERT INTO occurrences(id,user_id,routine_id,schedule_version,routine_version_id,occurrence_kind,time_identity,
      scheduled_for,occurrence_key,task_id,status)
      VALUES($1,$2,$3,1,$4,'SCHEDULED',$1::uuid::text,now(),$1::uuid::text,$5,'COMPLETED')`,[occurrence,owner,source,sourceRev,task]);
    if(verified) await db.query(`INSERT INTO audit_events(id,user_id,actor_type,actor_id,event_type,
      resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,$2,'SYSTEM','aion','ROUTINE_COUNT_RESULT','TASK',$3,'{"count":0}',now())`,[receipt,owner,task]);
    return {receipt,task};
  }
  return {owner,other,source,routine,revision,approval,addCompletion};
}

describe.runIf(enabled)("durable local condition admission",()=>{
  afterAll(()=>db.end());
  it("baselines without firing, ignores incomplete evidence, rejects another owner and atomically deduplicates the transition",async()=>{
    const f=await setup();
    const claim=()=>claimLocalCondition(db,f.owner,f.routine);
    expect(await claimLocalCondition(db,f.other,f.routine)).toBeNull();
    expect(await claim()).toEqual({status:"BASELINE",admitted:null});
    await f.addCompletion(false);
    expect(await claim()).toBeNull();
    const receipt=await f.addCompletion(true);
    const failedPool:AuthPool={query:db.query.bind(db),connect:async()=>{
      const client=await db.connect();
      return {release:client.release.bind(client),query:<T=Record<string,unknown>>(sql:string,params?:unknown[])=>
        sql.includes("INSERT INTO outbox")?Promise.reject(Error("SYNTHETIC_OUTBOX_FAILURE")):client.query<T>(sql,params)} as AuthClient;
    }};
    await expect(claimLocalCondition(failedPool,f.owner,f.routine)).rejects.toThrow("SYNTHETIC_OUTBOX_FAILURE");
    expect((await db.query("SELECT sample_count,transition_seq FROM routine_condition_states WHERE routine_id=$1",[f.routine])).rows)
      .toEqual([{sample_count:0,transition_seq:0}]);
    expect((await db.query("SELECT id FROM occurrences WHERE routine_id=$1",[f.routine])).rows).toHaveLength(0);
    const attempts=await Promise.all(Array.from({length:10},claim));
    const admitted=attempts.flatMap(result=>result?.admitted?[result.admitted]:[]);
    expect(admitted).toHaveLength(1);
    expect((await db.query(`SELECT o.id,o.task_id,b.event_type FROM occurrences o JOIN outbox b ON b.aggregate_id=o.task_id
      WHERE o.routine_id=$1 AND o.occurrence_kind='CONDITION'`,[f.routine])).rows)
      .toEqual([{id:admitted[0]!.occurrenceId,task_id:admitted[0]!.taskId,event_type:"ROUTINE_OCCURRENCE_QUEUED"}]);
    await db.query("UPDATE tasks SET result_ref=NULL WHERE id=$1",[receipt.task]);
    expect(await claim()).toBeNull();
    expect((await db.query("SELECT sample_count,transition_seq FROM routine_condition_states WHERE routine_id=$1",[f.routine])).rows)
      .toEqual([{sample_count:1,transition_seq:1}]);
  });
});
