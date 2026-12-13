import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {afterAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {claimDue} from "../../src/server/routines/claim-due.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const url=process.env.DATABASE_URL;
if(enabled && url!=="postgres://postgres:ci-password@localhost:5432/aion_ci")
  throw Error("DISPOSABLE_DB_REQUIRED");
const {Pool}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString?:string})=>AuthPool & {end():Promise<void>}};
const db=new Pool({connectionString:url});
async function fixture(interval=false){
  const owner=randomUUID(),id=randomUUID();
  const {rows:[clock]}=await db.query<{t:Date}>("SELECT clock_timestamp() AS t");
  const startAt=new Date(clock!.t.getTime()-(interval?150000:1000)).toISOString();
  const spec={schemaVersion:1,kind:interval?"INTERVAL":"ONCE",timezone:"UTC",startAt,
    enabled:true,scope:{read:true},objective:"Check",acceptanceCriteria:["Verified"],
    latePolicy:"CATCH_UP_BOUNDED",maxLatenessSeconds:600,maxCatchUp:1,
    ...(interval?{intervalMinutes:1}:{})};
  await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Fixture','ACTIVE')",[owner,owner]);
  await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES($1,true,'fixture')",[owner]);
  await db.query(`INSERT INTO routines(id,user_id,name,spec,timezone,enabled,next_due_at,late_policy,max_lateness_seconds,scope,budget_microusd)
    VALUES($1,$2,'Test',$3,'UTC',true,$4,'CATCH_UP_BOUNDED',600,$5,0)`,[id,owner,spec,startAt,spec.scope]);
  const revision=()=>db.query(`INSERT INTO routine_versions(user_id,routine_id,version_no,spec_hash,spec,scope_snapshot)
    SELECT user_id,id,schedule_version,repeat('a',64),spec,scope FROM routines WHERE id=$1`,[id]);
  await revision();
  return {owner,id,startAt,revision};
}
describe.runIf(enabled)("Transactional routine admission",()=>{
  afterAll(()=>db.end());
  it("leaves disabled, paused and stale-scope candidates untouched",async()=>{
    const {owner,id}=await fixture();
    await db.query("UPDATE routines SET enabled=false WHERE id=$1",[id]);
    expect(await claimDue(db,owner,id)).toEqual([]);
    await db.query("UPDATE routines SET enabled=true WHERE id=$1",[id]);
    await db.query("UPDATE system_controls SET dispatch_enabled=false WHERE user_id=$1",[owner]);
    expect(await claimDue(db,owner,id)).toEqual([]);
    await db.query("UPDATE system_controls SET dispatch_enabled=true WHERE user_id=$1",[owner]);
    await db.query("UPDATE routines SET scope=$2 WHERE id=$1",[id,{}]);
    expect(await claimDue(db,owner,id)).toEqual([]);
    expect((await db.query("SELECT id FROM routines WHERE id=$1 AND version=1 AND next_due_at IS NOT NULL",[id])).rows).toHaveLength(1);
  });
  it("isolates owners, races two clients and suppresses overlapping edits",async()=>{
    const {owner,id,startAt,revision}=await fixture();
    expect(await claimDue(db,randomUUID(),id)).toEqual([]);
    const tasks=(await Promise.all([claimDue(db,owner,id),claimDue(db,owner,id)])).flat();
    expect(tasks).toHaveLength(1);
    await db.query("UPDATE routines SET schedule_version=2,next_due_at=$2 WHERE id=$1",[id,startAt]);
    await revision();
    expect(await claimDue(db,owner,id)).toEqual([]);
    expect((await db.query(`SELECT t.id FROM occurrences o JOIN tasks t ON t.id=o.task_id
      JOIN task_events e ON e.task_id=t.id JOIN outbox b ON b.aggregate_id=t.id
      JOIN routines r ON r.id=o.routine_id WHERE r.id=$1 AND r.next_due_at IS NULL
      AND t.status='QUEUED' AND t.kind='ROUTINE_OCCURRENCE'`,[id])).rows).toEqual([{id:tasks[0]}]);
  });
  it("rolls back on outbox collision and retries the full window only once",async()=>{
    const {owner,id,startAt}=await fixture(true);
    const key=id+":SCHEDULED:"+startAt;
    await db.query("INSERT INTO outbox(user_id,event_type,aggregate_id,event_key,payload) VALUES($1,'TEST',$2,$3,'{}')",[owner,id,key]);
    await expect(claimDue(db,owner,id)).rejects.toMatchObject({code:"23505"});
    for(const table of ["tasks","task_events","occurrences"])
      expect((await db.query("SELECT id FROM "+table+" WHERE user_id=$1",[owner])).rows).toEqual([]);
    await db.query("DELETE FROM outbox WHERE user_id=$1 AND event_key=$2",[owner,key]);
    expect(await claimDue(db,owner,id)).toHaveLength(1);
    expect((await db.query("SELECT status FROM occurrences WHERE routine_id=$1 ORDER BY scheduled_for",[id])).rows)
      .toEqual([{status:"QUEUED"},{status:"SKIPPED_LIMIT"},{status:"SKIPPED_LIMIT"}]);
    expect((await db.query("SELECT id FROM routines WHERE id=$1 AND next_due_at=$2::timestamptz+interval '3 minutes'",[id,startAt])).rows).toHaveLength(1);
  });
});
