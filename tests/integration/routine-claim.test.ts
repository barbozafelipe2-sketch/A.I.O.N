import {spawn} from "node:child_process";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import {requestManual} from "../../src/server/routines/claim-due.js";
import {occurrencePage} from "../../src/server/routines/occurrences.js";
import {revokeRoutine} from "../../src/server/routines/manage.js";
import {controlHistoryMission,listHistoryMissions} from "../../src/server/missions/history.js";
import {createHistoryMission,readHistoryMission,advanceHistoryMission,InvalidMission} from "../../src/server/missions/history.js";
import {claimHistory,finishHistory,runVigia,readHistoryResults,claimCoalescedHistory,finishCoalescedHistory} from "../../src/server/routines/vigia.js";
import {historyOperation,historyObjective,historyCriterion} from "../../src/server/routines/history-contract.js";
import {manageRoutine,RoutineInputError} from "../../src/server/routines/manage.js";
import {runLocalTick} from "../../src/server/routines/tick.js";
import {sweepDue} from "../../src/server/routines/scheduler.js";
import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {afterAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {claimDue,setRoutineEnabled} from "../../src/server/routines/claim-due.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const url=process.env.DATABASE_URL;
if(enabled && url!=="postgres://postgres:ci-password@localhost:5432/aion_ci")
  throw Error("DISPOSABLE_DB_REQUIRED");
const {Pool}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString?:string})=>AuthPool & {end():Promise<void>}};
const db=new Pool({connectionString:url});
async function fixture(interval=false,civil=false,history=false,outage=false,coalesce=false){
  const owner=randomUUID(),id=randomUUID();
  const {rows:[clock]}=await db.query<{t:Date}>("SELECT clock_timestamp() AS t");
  const startAt=new Date(civil ? Math.floor((clock!.t.getTime()-(outage?30*86_400_000:0))/60000)*60000 :
    clock!.t.getTime()-(outage?30*86_400_000:interval?150000:1000)).toISOString();
  const timezone=civil?"Asia/Kolkata":"UTC";
  const localTime=new Date(Date.parse(startAt)+330*60000).toISOString().slice(11,16);
  const spec={schemaVersion:1,kind:civil?"DAILY":interval?"INTERVAL":"ONCE",timezone,startAt,
    ...(civil?{localTime,dstFoldPolicy:"EARLIEST",dstGapPolicy:"SKIP"}:{}),
    enabled:true,scope:{read:true},objective:"Check",acceptanceCriteria:["Verified"],
    ...(history?{operation:historyOperation,objective:historyObjective,acceptanceCriteria:[historyCriterion],budgetMicrousd:0}:{}),
    latePolicy:coalesce?"COALESCE":"CATCH_UP_BOUNDED",maxLatenessSeconds:600,...(coalesce?{}:{maxCatchUp:1}),
    ...(interval?{intervalMinutes:1}:{})};
  await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Fixture','ACTIVE')",[owner,owner]);
  await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES($1,true,'fixture')",[owner]);
  await db.query(`INSERT INTO routines(id,user_id,name,spec,timezone,enabled,next_due_at,late_policy,max_lateness_seconds,scope,budget_microusd)
    VALUES($1,$2,'Test',$3,$6,true,$4,$7,600,$5,0)`,[id,owner,spec,startAt,spec.scope,timezone,spec.latePolicy]);
  const activationTask=randomUUID();
  await db.query("INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,status) VALUES($1,$2,'TEST','Activation','Fixture','[]','COMPLETED')",[activationTask,owner]);
  const revision=async()=>{
    const version=randomUUID(),approval=randomUUID();
    await db.query(`INSERT INTO routine_versions(id,user_id,routine_id,version_no,spec_hash,spec,scope_snapshot,approval_ref)
      SELECT $2,user_id,id,schedule_version,encode(sha256(convert_to(spec::text,'UTF8')),'hex'),spec,scope,$3
      FROM routines WHERE id=$1`,[id,version,approval]);
    await db.query(`INSERT INTO approvals(id,user_id,task_id,action,resource,params_hash,max_cost_microusd,
      consumed_cost_microusd,nonce_hash,status,expires_at,approved_at)
      SELECT approval_ref,user_id,$2,'ROUTINE_ACTIVATE',id::text,spec_hash,0,0,$3,'APPROVED',now()+interval '1 hour',now()
      FROM routine_versions WHERE id=$1`,[version,activationTask,randomUUID()]);
  };
  await revision();
  return {owner,id,startAt,revision};
}
// Adapted from Zeus Proxy's Pegasus process-resume acceptance scenario.
const processRole=process.env.AION_ROUTINE_PROCESS_FIXTURE;
const fixtureDir=process.env.AION_ROUTINE_PROCESS_DIR;
const thisFile=fileURLToPath(import.meta.url);
const vitestCli=join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")),"vitest.mjs");
const errCode=(e:unknown)=>(e as NodeJS.ErrnoException).code;
const killGroup=(pid:number)=>{try{process.kill(-pid,"SIGKILL");}catch(e){if(errCode(e)!=="ESRCH")throw e;}};

describe.runIf(enabled&&Boolean(processRole)&&process.platform==="linux")("routine process fixture",()=>{
  afterAll(()=>db.end());
  it("executes just the requested fixture step in this process",async()=>{
    if(!fixtureDir)throw Error("FIXTURE_DIRECTORY_REQUIRED");
    const owner=await readFile(join(fixtureDir,"owner"),"utf8");
    if(processRole==="claim"){
      const claim=await claimHistory(db,owner);
      if(!claim)throw Error("FIXTURE_CLAIM_REQUIRED");
      await writeFile(join(fixtureDir,"committed-claim"),JSON.stringify(claim),{flag:"wx"});
      // Parent kills this fixture after checking the committed checkpoint.
      await new Promise<void>(()=>{setInterval(()=>undefined,3000).unref();});
    }else if(processRole==="recover"){
      const claim=await claimHistory(db,owner);
      if(!claim)throw Error("FIXTURE_RECOVERY_REQUIRED");
      const result=await finishHistory(db,owner,claim);
      if(!result||result.next!=="COMPLETED")throw Error("FIXTURE_COMPLETION_REQUIRED");
      if(await claimHistory(db,owner))throw Error("FIXTURE_REPLAY_MUST_NOT_CLAIM");
      await writeFile(join(fixtureDir,"recovered"),JSON.stringify({task:claim.task,fence:claim.fence}),{flag:"wx"});
    }else throw Error("INVALID_FIXTURE_ROLE");
  },20000);
});

describe.runIf(enabled&&!processRole)("Transactional routine admission",()=>{
  afterAll(()=>db.end());
  it("recovers a month-long UTC outage without replaying expired slots or duplicating coverage",async()=>{
    const {owner,id,startAt}=await fixture(true,false,true,true);
    const reads=await Promise.all(Array.from({length:10},()=>claimDue(db,owner,id)));
    expect(reads.flat()).toHaveLength(1);
    expect(await claimDue(db,owner,id)).toEqual([]);
    const {rows}=await db.query<{safe_metadata:{count:number;firstScheduledFor:string;reason:string}}>(
      "SELECT safe_metadata FROM audit_events WHERE user_id=$1 AND event_type='ROUTINE_EXPIRED_PREFIX'",[owner]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.safe_metadata).toMatchObject({firstScheduledFor:startAt,reason:"SKIPPED_LATE"});
    expect(rows[0]!.safe_metadata.count).toBeGreaterThan(40_000);
    const {rows:occ}=await db.query<{status:string}>(
      "SELECT status FROM occurrences WHERE user_id=$1 AND routine_id=$2",[owner,id]);
    expect(occ.filter(row=>row.status==="QUEUED")).toHaveLength(1);
    expect(occ.length).toBeLessThanOrEqual(11);
    expect((await db.query("SELECT id FROM outbox WHERE user_id=$1",[owner])).rows).toHaveLength(1);
  });
  it("only with explicit local opt-in persists one coalesced task and its uniquely covered slots",async()=>{
    const {owner,id,startAt}=await fixture(true,false,true,false,true);
    expect(await claimDue(db,owner,id)).toEqual([]);
    expect(await claimDue(db,randomUUID(),id,{allowCoalescing:true})).toEqual([]);
    const force=()=>claimDue(db,owner,id,{allowCoalescing:true});
    const jobs=(await Promise.all(Array.from({length:10},force))).flat();
    expect(jobs).toHaveLength(1);
    const {rows:[covered]}=await db.query<{payload:{projection:{coveredTimeIdentities:string[]}}}>(
      "SELECT payload FROM outbox WHERE aggregate_id=$1",[jobs[0]]);
    expect(covered!.payload.projection.coveredTimeIdentities).toHaveLength(3);
    expect(covered!.payload.projection.coveredTimeIdentities[0]).toBe(startAt);
    const {rows:grouped}=await db.query(
      "SELECT occurrence_kind,status,count(*)::int AS count FROM occurrences WHERE routine_id=$1 GROUP BY 1,2 ORDER BY 1",[id]);
    expect(grouped).toEqual([
      {occurrence_kind:"COALESCED",status:"QUEUED",count:1},
      {occurrence_kind:"SCHEDULED",status:"COVERED",count:3},
    ]);
    // Simulate re-reading an already covered cursor; no additional tasks or receipts.
    await db.query("UPDATE routines SET next_due_at=$2 WHERE id=$1",[id,startAt]);
    expect(await force()).toEqual([]);
    expect((await db.query("SELECT id FROM outbox WHERE user_id=$1",[owner])).rows).toHaveLength(1);
  });
  it("completes an exact coalesced receipt only once using the explicit local worker",async()=>{
    const {owner,id}=await fixture(true,false,true,false,true);
    const [task]=await claimDue(db,owner,id,{allowCoalescing:true});
    expect(await claimHistory(db,owner)).toBeNull();
    expect(await claimCoalescedHistory(db,randomUUID())).toBeNull();
    const claim=await claimCoalescedHistory(db,owner);
    expect(claim).toMatchObject({task,next:"RUNNING"});
    if(!claim)throw Error("COALESCED_CLAIM_EXPECTED");
    const finishes=await Promise.all(Array.from({length:6},()=>finishCoalescedHistory(db,owner,claim)));
    expect(finishes.filter(item=>item?.next==="COMPLETED")).toHaveLength(1);
    const result=await occurrencePage(db,owner,id,null);
    expect(result.items.find(item=>"kind" in item && item.kind==="COALESCED")).toMatchObject({status:"COMPLETED",count:"2"});
    expect((await db.query("SELECT id FROM audit_events WHERE user_id=$1 AND event_type='ROUTINE_COUNT_RESULT'",[owner])).rows).toHaveLength(1);
    expect(await claimCoalescedHistory(db,owner)).toBeNull();
  });
  it("blocks grouped completion when a nominal slot no longer proves coverage",async()=>{
    const {owner,id}=await fixture(true,false,true,false,true);
    await claimDue(db,owner,id,{allowCoalescing:true});
    const claim=await claimCoalescedHistory(db,owner);
    if(!claim)throw Error("COALESCED_CLAIM_EXPECTED");
    await db.query("UPDATE occurrences SET status='SKIPPED_LATE' WHERE user_id=$1 AND status='COVERED'",[owner]);
    expect(await finishCoalescedHistory(db,owner,claim)).toMatchObject({next:"BLOCKED"});
    expect((await db.query("SELECT id FROM audit_events WHERE user_id=$1 AND event_type='ROUTINE_COUNT_RESULT'",[owner])).rows).toHaveLength(0);
  });
  it("explicit local tick completes grouped history without a browser and leaves the default off",async()=>{
    const {owner,id}=await fixture(true,false,true,false,true);
    expect((await runLocalTick(db,owner,{routines:true,missions:false})).queued).toBe(0);
    const before=await occurrencePage(db,owner,id,null);
    expect(before.items).toHaveLength(0);
    const opts={routines:true,missions:false,localCoalescing:true as const};
    await runLocalTick(db,owner,opts);
    await runLocalTick(db,owner,opts);
    const result=await occurrencePage(db,owner,id,null);
    expect(result.items.filter(item=>"kind" in item && item.kind==="COALESCED"))
      .toMatchObject([{status:"COMPLETED",count:"2"}]);
  });
  it("pages expired civil slots without renewing the bounded catch-up allowance",async()=>{
    const {owner,id}=await fixture(false,true,true,true);
    const next=async()=>(await db.query<{next_due_at:Date}>("SELECT next_due_at FROM routines WHERE id=$1",[id])).rows[0]!.next_due_at;
    const first=await next();
    const noJob=await claimDue(db,owner,id);
    expect(noJob).toHaveLength(0);
    expect((await next()).getTime()).toBeGreaterThan(first.getTime());
    const jobs:string[]=[];
    for(let i=0;i<4;i++) jobs.push(...await claimDue(db,owner,id));
    expect(jobs).toHaveLength(1);
    const {rows}=await db.query<{status:string;n:number}>(
      "SELECT status,count(*)::int AS n FROM occurrences WHERE user_id=$1 AND routine_id=$2 GROUP BY status ORDER BY status",[owner,id]);
    expect(rows).toEqual([{status:"QUEUED",n:1},{status:"SKIPPED_LATE",n:30}]);
    expect((await db.query("SELECT id FROM outbox WHERE user_id=$1",[owner])).rows).toHaveLength(1);
  });
  it("admits 20 concurrent manual retries once without shifting the calendar",async()=>{
    const {owner,id}=await fixture(true,false,true);
    const key=randomUUID();
    const cursor=()=>db.query("SELECT version,next_due_at FROM routines WHERE id=$1",[id]);
    const before=await cursor();
    const results=await Promise.all(Array.from({length:20},()=>requestManual(db,owner,id,key,1)));
    expect(results[0]?.taskId).toBeTruthy();
    expect(new Set(results.map(r=>r?.taskId)).size).toBe(1);
    expect((await cursor()).rows).toEqual(before.rows);
    expect(await requestManual(db,owner,id,key,2)).toBeNull();
    expect(await claimDue(db,owner,id)).toHaveLength(1);
    await runVigia(db,owner);
    const page=await occurrencePage(db,owner,id,null);
    expect(page.items).toHaveLength(4);
    expect(page.items[0]).toMatchObject({kind:"MANUAL",status:"COMPLETED",count:"3"});
    expect(await requestManual(db,owner,id,key,1)).toEqual(results[0]);
    expect((await db.query("SELECT id FROM outbox WHERE user_id=$1",[owner])).rows).toHaveLength(2);
    expect((await db.query("SELECT id FROM cost_ledger WHERE user_id=$1",[owner])).rows).toHaveLength(0);
  });
  it("rejects manual runs outside the active grant or zero-cost operation",async()=>{
    const {owner,id}=await fixture(false,false,true);
    const manual=()=>requestManual(db,owner,id,randomUUID(),1);
    expect(await requestManual(db,randomUUID(),id,randomUUID(),1)).toBeNull();
    const other=await fixture();
    expect(await requestManual(db,other.owner,other.id,randomUUID(),1)).toBeNull();
    await db.query("UPDATE routines SET enabled=false WHERE id=$1",[id]);
    expect(await manual()).toBeNull();
    await db.query("UPDATE routines SET enabled=true WHERE id=$1",[id]);
    await db.query("UPDATE system_controls SET dispatch_enabled=false WHERE user_id=$1",[owner]);
    expect(await manual()).toBeNull();
    await db.query("UPDATE system_controls SET dispatch_enabled=true WHERE user_id=$1",[owner]);
    await db.query("UPDATE approvals SET consumed_dispatches=max_dispatches WHERE user_id=$1",[owner]);
    expect(await manual()).toBeNull();
    await db.query("UPDATE approvals SET consumed_dispatches=0,expires_at=now()-interval '1 second' WHERE user_id=$1",[owner]);
    expect(await manual()).toBeNull();
    expect((await occurrencePage(db,owner,id,null)).items).toHaveLength(0);
  });
  it("paginates tied occurrence times and rejects foreign cursors",async()=>{
    const {owner,id}=await fixture(false,false,true);
    for(let i=0;i<12;i++) await requestManual(db,owner,id,randomUUID(),1);
    await db.query("UPDATE occurrences SET scheduled_for=now() WHERE routine_id=$1",[id]);
    const first=await occurrencePage(db,owner,id,null);
    expect(first.items).toHaveLength(10);
    const second=await occurrencePage(db,owner,id,first.next);
    expect(second.next).toBeNull();
    expect(new Set([...first.items,...second.items].map(r=>r.id)).size).toBe(12);
    expect((await occurrencePage(db,randomUUID(),id,null)).items).toHaveLength(0);
    expect((await occurrencePage(db,owner,id,randomUUID())).items).toHaveLength(0);
  });
  it("revokes every grant for this routine without touching other accounts",async()=>{
    const {owner,id,revision}=await fixture(false,false,true);
    const [task]=await claimDue(db,owner,id);
    await db.query("UPDATE routines SET schedule_version=2 WHERE id=$1",[id]);
    await revision();
    expect(await revokeRoutine(db,randomUUID(),id,2)).toBeNull();
    expect(await revokeRoutine(db,owner,id,1)).toBeNull();
    expect(await revokeRoutine(db,owner,id,2)).toEqual({enabled:false,version:3});
    expect((await db.query("SELECT status FROM approvals WHERE user_id=$1",[owner])).rows).toEqual([{status:"REVOKED"},{status:"REVOKED"}]);
    expect(await claimHistory(db,owner)).toMatchObject({task,next:"BLOCKED"});
    expect(await setRoutineEnabled(db,owner,id,3,true)).toBeNull();
  });
  it("preserves progress across pause, rejects stale commands and audits by type",async()=>{
    const {owner,id}=await fixture();
    await claimDue(db,owner,id);
    const task=await createHistoryMission(db,owner,{clientRequestId:randomUUID(),objective:"Audit routine history by occurrence type",
      authorizedScope:{routineId:id,read:true}},"GROUPS_FIRST");
    if(!task) throw Error("MISSING_TASK");
    const control=(action:string,expectedVersion:number)=>controlHistoryMission(db,owner,task,{action,expectedVersion});
    expect(await listHistoryMissions(db,owner)).toMatchObject([{id:task,version:1}]);
    expect(await listHistoryMissions(db,randomUUID())).toEqual([]);
    expect(await controlHistoryMission(db,randomUUID(),task,{action:"pause",expectedVersion:1})).toBeNull();
    await advanceHistoryMission(db,owner);
    expect(await control("pause",1)).toBeNull();
    expect(await control("pause",2)).toEqual({status:"PAUSED",version:3});
    expect(await advanceHistoryMission(db,owner)).toBeNull();
    expect(await control("resume",3)).toEqual({status:"QUEUED",version:4});
    await advanceHistoryMission(db,owner);
    expect((await advanceHistoryMission(db,owner))?.next).toBe("COMPLETED");
    expect(await readHistoryMission(db,owner,task)).toMatchObject({result:{groups:{SCHEDULED:"1"}}});
    expect((await db.query("SELECT id FROM checkpoints WHERE task_id=$1",[task])).rows).toHaveLength(3);
    expect(await control("cancel",6)).toBeNull();
  });
  it("cancels pending work while retaining completed steps",async()=>{
    const {owner,id}=await fixture();
    const task=await createHistoryMission(db,owner,{clientRequestId:randomUUID(),objective:"Audit routine history by status",
      authorizedScope:{routineId:id,read:true}});
    if(!task) throw Error("MISSING_TASK");
    await advanceHistoryMission(db,owner);
    expect(await controlHistoryMission(db,owner,task,{action:"cancel",expectedVersion:2})).toMatchObject({status:"CANCELLED"});
    expect(await advanceHistoryMission(db,owner)).toBeNull();
    expect(await controlHistoryMission(db,owner,task,{action:"resume",expectedVersion:3})).toBeNull();
    expect((await db.query("SELECT status FROM steps WHERE task_id=$1 ORDER BY status",[task])).rows)
      .toEqual([{status:"CANCELLED"},{status:"CANCELLED"},{status:"COMPLETED"}]);
  });
  it("blocks a mission with a missing persisted dependency",async()=>{
    const {owner,id}=await fixture();
    const task=await createHistoryMission(db,owner,{clientRequestId:randomUUID(),objective:"Audit routine history by status",
      authorizedScope:{routineId:id,read:true}});
    await db.query("DELETE FROM step_dependencies WHERE task_id=$1",[task]);
    expect(await advanceHistoryMission(db,owner)).toMatchObject({next:"BLOCKED",reason:"INVALID_GRAPH"});
    expect(await readHistoryMission(db,owner,task!)).toMatchObject({result:null});
  });
  it("persists dependencies, replans on changed counts and verifies a single result",async()=>{
    const {owner,id}=await fixture();
    const req={clientRequestId:randomUUID(),objective:"Audit routine history by status",authorizedScope:{routineId:id,read:true}};
    const create=()=>createHistoryMission(db,owner,req);
    const [task,duplicate]=await Promise.all([create(),create()]);
    expect(task).toBeTruthy();
    expect(task).toBe(duplicate);
    expect((await db.query("SELECT step_id FROM step_dependencies WHERE task_id=$1",[task])).rows).toHaveLength(2);
    const run=()=>advanceHistoryMission(db,owner);
    expect(await run()).toMatchObject({reason:"STEP_COMPLETE"});
    await claimDue(db,owner,id);
    expect(await run()).toMatchObject({reason:"STEP_COMPLETE"});
    expect(await run()).toMatchObject({reason:"REPLAN"});
    expect(await run()).toMatchObject({reason:"STEP_COMPLETE"});
    const attempts=await Promise.all([run(),run()]);
    expect(attempts.filter(a=>a?.next==="COMPLETED")).toHaveLength(1);
    expect(await readHistoryMission(db,owner,task!)).toMatchObject({status:"COMPLETED",planVersion:2,result:{total:"1"}});
    expect(await readHistoryMission(db,randomUUID(),task!)).toBeNull();
    expect(await run()).toBeNull();
    expect((await db.query(`SELECT e.safe_metadata AS result FROM tasks t JOIN audit_events e ON e.id::text=t.result_ref
      WHERE t.id=$1 AND t.active_plan_version=2`,[task])).rows).toMatchObject([{result:{total:"1",groups:{QUEUED:"1"},
        receipts:[{status:"PASS"},{status:"PASS"}]}}]);
    expect((await db.query("SELECT id FROM checkpoints WHERE task_id=$1",[task])).rows).toHaveLength(5);
  });
  it("rejects foreign scopes, paid actions and pauses, then blocks after a second drift",async()=>{
    const {owner,id}=await fixture();
    const req={clientRequestId:randomUUID(),objective:"Audit routine history by status",authorizedScope:{routineId:id,read:true}};
    expect(await createHistoryMission(db,randomUUID(),req)).toBeNull();
    await expect(createHistoryMission(db,owner,{...req,requestedBudgetMicrousd:1})).rejects.toBeInstanceOf(InvalidMission);
    const task=await createHistoryMission(db,owner,req);
    const run=()=>advanceHistoryMission(db,owner);
    await db.query("UPDATE tasks SET pause_requested_at=now() WHERE id=$1",[task]);
    expect(await run()).toBeNull();
    await db.query("UPDATE tasks SET pause_requested_at=NULL WHERE id=$1",[task]);
    await run();await run();
    await claimDue(db,owner,id);
    expect((await run())?.reason).toBe("REPLAN");
    await run();
    await db.query("UPDATE occurrences SET status='BLOCKED' WHERE routine_id=$1",[id]);
    expect((await run())?.next).toBe("BLOCKED");
    expect((await db.query("SELECT result_ref FROM tasks WHERE id=$1",[task])).rows).toEqual([{result_ref:null}]);
  });
  it("runs an approved API draft and returns its count only to the owner",async()=>{
    const {owner}=await fixture();
    const draft={clientRequestId:randomUUID(),confirmScope:true,name:"Count",spec:{
      operation:historyOperation,objective:historyObjective,acceptanceCriteria:[historyCriterion],
      scope:{read:true},maxLatenessSeconds:900,latePolicy:"CATCH_UP_BOUNDED",maxCatchUp:3,schedule:{schemaVersion:1,
        kind:"INTERVAL",intervalMinutes:1,timezone:"UTC",startAt:"2001-01-01T00:00:00.000Z"}}};
    const created=await manageRoutine(db,owner,null,"create",draft);
    if(!created) throw Error("CREATE_FAILED");
    const {id,revisionId,specHash}=created;
    await manageRoutine(db,owner,id,"approve",{clientRequestId:randomUUID(),expectedVersion:1,revisionId,specHash,
      confirmScope:true,expiresAt:new Date(Date.now()+3600000).toISOString()});
    expect(await setRoutineEnabled(db,owner,id,2,true)).toEqual({enabled:true,version:3});
    await db.query("UPDATE routines SET next_due_at=next_due_at-interval '3 minutes' WHERE id=$1",[id]);
    expect(await claimDue(db,owner,id)).toHaveLength(3);
    await runVigia(db,owner);
    await runVigia(db,owner);
    expect(await readHistoryResults(db,owner,id)).toMatchObject([{count:"2"},{count:"1"},{count:"0"}]);
    expect(await readHistoryResults(db,randomUUID(),id)).toEqual([]);
  });
  it("recovers after a committed checkpoint and rejects a stale worker",async()=>{
    const {owner,id}=await fixture(false,false,true);
    const [task]=await claimDue(db,owner,id);
    const first=await claimHistory(db,owner);
    if(!first) throw Error("NO_CLAIM");
    expect(await claimHistory(db,owner)).toBeNull();
    await db.query("UPDATE tasks SET lease_until=now()-interval '1 second' WHERE id=$1",[task]);
    const second=await claimHistory(db,owner);
    if(!second) throw Error("NO_RECOVERY");
    expect(second.fence).toBe(first.fence+1);
    expect(await finishHistory(db,owner,first)).toBeNull();
    const attempts=await Promise.all([finishHistory(db,owner,second),finishHistory(db,owner,second)]);
    expect(attempts.filter(x=>x?.next==="COMPLETED")).toHaveLength(1);
    expect((await db.query("SELECT id FROM checkpoints WHERE task_id=$1",[task])).rows).toHaveLength(2);
    expect((await db.query("SELECT safe_metadata FROM audit_events WHERE resource_id=$1 AND event_type='ROUTINE_COUNT_RESULT'",[task])).rows)
      .toEqual([{safe_metadata:{count:"0"}}]);
  });
  it.runIf(process.platform==="linux")("resumes the same routine after the worker dies and commits one verified result",async()=>{
    const {owner,id}=await fixture(false,false,true);
    const [task]=await claimDue(db,owner,id);
    expect(task).toBeTruthy();
    const dir=await mkdtemp(join(tmpdir(),"aion-routine-worker-"));
    const childPids=new Set<number>();
    const start=(role:"claim"|"recover")=>{
      const proc=spawn(process.execPath,[vitestCli,"run","--no-file-parallelism",thisFile],{
        detached:true,stdio:["ignore","pipe","pipe"],env:{PATH:process.env.PATH,AION_AUTH_DB_TEST:"1",DATABASE_URL:url,
          AION_ROUTINE_PROCESS_FIXTURE:role,AION_ROUTINE_PROCESS_DIR:dir},
      });
      if(proc.pid)childPids.add(proc.pid);
      let exited=false,log="";
      proc.stdout.on("data",d=>{log=(log+String(d)).slice(-3000);});
      proc.stderr.on("data",d=>{log=(log+String(d)).slice(-3000);});
      const closed=new Promise<{code:number|null;signal:string|null}>((resolve,reject)=>{
        proc.once("error",reject);
        proc.once("exit",(code,signal)=>{exited=true;if(proc.pid)childPids.delete(proc.pid);resolve({code,signal});});
      });
      void closed.catch(()=>undefined);
      return {proc,closed,diagnose:()=>{if(exited)throw Error("ROUTINE_FIXTURE_EXITED "+log);},log:()=>log};
    };
    try{
      await writeFile(join(dir,"owner"),owner,{flag:"wx"});
      const initial=start("claim");
      const marker=join(dir,"committed-claim");
      await expect.poll(async()=>{
        initial.diagnose();
        return readFile(marker,"utf8").then(v=>v.endsWith("}")).catch(e=>{if(errCode(e)==="ENOENT")return false;throw e;});
      },{timeout:10000,interval:50}).toBe(true);
      const first=JSON.parse(await readFile(marker,"utf8")) as Parameters<typeof finishHistory>[2];
      expect(first.task).toBe(task);
      expect((await db.query("SELECT status FROM tasks WHERE id=$1 AND user_id=$2",[task,owner])).rows).toEqual([{status:"RUNNING"}]);
      killGroup(initial.proc.pid!);
      expect(await initial.closed).toEqual({code:null,signal:"SIGKILL"});
      // Only the disposable lease is advanced. No hosted scheduler or provider is used.
      await db.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1 AND user_id=$2",[task,owner]);
      const restart=start("recover");
      const result=await restart.closed;
      expect(result,restart.log()).toEqual({code:0,signal:null});
      expect(JSON.parse(await readFile(join(dir,"recovered"),"utf8"))).toEqual({task,fence:first.fence+1});
      expect(await finishHistory(db,owner,first)).toBeNull();
      expect((await db.query("SELECT id FROM audit_events WHERE resource_id=$1 AND event_type='ROUTINE_COUNT_RESULT'",[task])).rows).toHaveLength(1);
      expect((await db.query("SELECT id FROM cost_ledger WHERE user_id=$1",[owner])).rows).toHaveLength(0);
    }finally{
      for(const pid of childPids)killGroup(pid);
      await rm(dir,{recursive:true,force:true});
    }
  },30000);
  it("blocks if consent is revoked between claim and finish",async()=>{
    const {owner,id}=await fixture(false,false,true);
    await claimDue(db,owner,id);
    const first=await claimHistory(db,owner);
    if(!first) throw Error("NO_CLAIM");
    await db.query("UPDATE approvals SET status='REVOKED' WHERE user_id=$1",[owner]);
    expect((await finishHistory(db,owner,first))?.next).toBe("BLOCKED");
    expect((await db.query("SELECT result_ref FROM tasks WHERE id=$1",[first.task])).rows).toEqual([{result_ref:null}]);
  });
  it("ignores free text, another owner, paused work and disabled dispatch",async()=>{
    const plain=await fixture();
    await claimDue(db,plain.owner,plain.id);
    expect(await claimHistory(db,plain.owner)).toBeNull();
    const {owner,id}=await fixture(false,false,true);
    const [task]=await claimDue(db,owner,id);
    expect(await claimHistory(db,randomUUID())).toBeNull();
    await db.query("UPDATE tasks SET pause_requested_at=now() WHERE id=$1",[task]);
    expect(await claimHistory(db,owner)).toBeNull();
    await db.query("UPDATE tasks SET pause_requested_at=NULL WHERE id=$1",[task]);
    await db.query("UPDATE system_controls SET dispatch_enabled=false WHERE user_id=$1",[owner]);
    expect(await claimHistory(db,owner)).toBeNull();
    await db.query("UPDATE system_controls SET dispatch_enabled=true WHERE user_id=$1",[owner]);
    await runVigia(db,owner);
    expect((await db.query("SELECT status FROM occurrences WHERE task_id=$1",[task])).rows).toEqual([{status:"COMPLETED"}]);
  });
  it("deduplicates creates and approvals and pauses edits until new consent",async()=>{
    const {owner}=await fixture();
    const draft={clientRequestId:randomUUID(),confirmScope:true,name:"Daily review",
      spec:{objective:"Read",acceptanceCriteria:["Reviewed"],scope:{read:true},maxLatenessSeconds:900,latePolicy:"SKIP",
        schedule:{schemaVersion:1,kind:"DAILY",timezone:"America/New_York",startAt:"2026-01-01T00:00:00.000Z",
          localTime:"09:30",dstGapPolicy:"SKIP",dstFoldPolicy:"EARLIEST"}}};
    const create=()=>manageRoutine(db,owner,null,"create",draft);
    const [first,second]=await Promise.all([create(),create()]);
    expect(first).toEqual(second);
    if(!first) throw Error("CREATE_FAILED");
    const {id,revisionId,specHash}=first;
    expect(await manageRoutine(db,owner,null,"create",{...draft,name:"Different"})).toBeNull();
    expect(await setRoutineEnabled(db,owner,id,1,true)).toBeNull();
    const consent={clientRequestId:randomUUID(),expectedVersion:1,revisionId,specHash,confirmScope:true,
      expiresAt:new Date(Date.now()+3600000).toISOString()};
    expect(await manageRoutine(db,owner,id,"approve",{...consent,specHash:"0".repeat(64)})).toBeNull();
    const approve=()=>manageRoutine(db,owner,id,"approve",consent);
    expect(await approve()).toEqual({...first,version:2});
    expect(await approve()).toEqual({...first,version:2});
    expect(await setRoutineEnabled(db,owner,id,2,true)).toEqual({enabled:true,version:3});
    const edit={...draft,expectedVersion:3,clientRequestId:randomUUID(),name:"Revised"};
    expect(await manageRoutine(db,owner,id,"edit",edit)).toMatchObject({version:4});
    expect(await manageRoutine(db,owner,id,"edit",{...edit,clientRequestId:randomUUID()})).toBeNull();
    expect(await setRoutineEnabled(db,owner,id,4,true)).toBeNull();
    expect(await manageRoutine(db,owner,id,"approve",{...consent,expectedVersion:4,clientRequestId:randomUUID()})).toBeNull();
    expect((await db.query("SELECT enabled,schedule_version FROM routines WHERE id=$1",[id])).rows)
      .toEqual([{enabled:false,schedule_version:2}]);
    expect((await db.query("SELECT id FROM approvals WHERE resource=$1",[revisionId])).rows).toHaveLength(1);
  });
  it("rejects write access and past one-offs",async()=>{
    const {owner}=await fixture();
    const draft={clientRequestId:randomUUID(),confirmScope:true,name:"One",
      spec:{objective:"Read",acceptanceCriteria:["Reviewed"],scope:{read:true},maxLatenessSeconds:60,latePolicy:"SKIP",
        schedule:{schemaVersion:1,kind:"ONCE",timezone:"UTC",startAt:"2001-01-01T00:00:00.000Z"}}};
    await expect(manageRoutine(db,owner,null,"create",draft)).rejects.toBeInstanceOf(RoutineInputError);
    await expect(manageRoutine(db,owner,null,"create",{...draft,spec:{...draft.spec,scope:{write:true},
      schedule:{...draft.spec.schedule,startAt:"2090-01-01T00:00:00.000Z"}}})).rejects.toBeInstanceOf(RoutineInputError);
    expect((await db.query("SELECT request_id FROM api_idempotency WHERE user_id=$1",[owner])).rows).toEqual([]);
  });
  it("pauses, resumes and admits only once across simultaneous sweeps",async()=>{
    const {owner,id}=await fixture();
    expect(await setRoutineEnabled(db,randomUUID(),id,1,false)).toBeNull();
    expect(await setRoutineEnabled(db,owner,id,1,false)).toEqual({enabled:false,version:2});
    expect(await setRoutineEnabled(db,owner,id,2,false)).toEqual({enabled:false,version:2});
    expect(await sweepDue(db,owner)).toEqual({checked:0,queued:0,failed:0});
    expect(await setRoutineEnabled(db,owner,id,1,true)).toBeNull();
    expect(await setRoutineEnabled(db,owner,id,2,true)).toEqual({enabled:true,version:3});
    expect((await sweepDue(db,randomUUID())).checked).toBe(0);
    const results=await Promise.all([sweepDue(db,owner),sweepDue(db,owner)]);
    expect(results.reduce((n,r)=>n+r.queued,0)).toBe(1);
    expect((await db.query("SELECT id FROM audit_events WHERE user_id=$1 AND resource_id=$2",[owner,id])).rows).toHaveLength(2);
  });
  it("allows a safety stop after revocation but refuses a restart",async()=>{
    const {owner,id}=await fixture();
    await db.query("UPDATE approvals SET status='REVOKED' WHERE user_id=$1",[owner]);
    expect(await setRoutineEnabled(db,owner,id,1,false)).toEqual({enabled:false,version:2});
    expect(await setRoutineEnabled(db,owner,id,2,true)).toBeNull();
  });
  it("isolates a bad cursor within one owner's batch",async()=>{
    const {owner,id}=await fixture();
    const bad=randomUUID(),rev=randomUUID(),approval=randomUUID();
    await db.query(`INSERT INTO routines(id,user_id,name,spec,timezone,enabled,next_due_at,late_policy,max_lateness_seconds,scope,budget_microusd)
      SELECT $2,user_id,name,spec,timezone,true,next_due_at-interval '1 minute',late_policy,max_lateness_seconds,scope,0
      FROM routines WHERE id=$1`,[id,bad]);
    await db.query(`INSERT INTO routine_versions(id,user_id,routine_id,version_no,spec_hash,spec,scope_snapshot,approval_ref)
      SELECT $2,user_id,$3,1,spec_hash,spec,scope_snapshot,$4 FROM routine_versions WHERE routine_id=$1`,[id,rev,bad,approval]);
    await db.query(`INSERT INTO approvals(id,user_id,task_id,action,resource,params_hash,max_cost_microusd,
      consumed_cost_microusd,nonce_hash,status,expires_at,approved_at)
      SELECT $2,user_id,task_id,action,$3,params_hash,0,0,$4,status,expires_at,approved_at FROM approvals WHERE user_id=$1`,
      [owner,approval,rev,randomUUID()]);
    expect(await sweepDue(db,owner)).toEqual({checked:2,queued:1,failed:1});
    expect((await db.query("SELECT routine_id FROM occurrences WHERE user_id=$1",[owner])).rows).toEqual([{routine_id:id}]);
  });
  it("queues a civil slot with its offset and approval snapshot",async()=>{
    const {owner,id,startAt}=await fixture(false,true);
    expect(await claimDue(db,owner,id)).toHaveLength(1);
    const result=await db.query(`SELECT b.payload->'projection'->>'offsetMinutes' AS offset_minutes
      FROM occurrences o JOIN outbox b ON b.aggregate_id=o.task_id
      JOIN routines r ON r.id=o.routine_id JOIN routine_versions v ON v.id=o.routine_version_id
      WHERE r.id=$1 AND r.next_due_at=$2::timestamptz+interval '24 hours'
      AND b.payload->>'approvalId'=v.approval_ref::text AND o.time_identity LIKE 'civil:Asia/%'`,[id,startAt]);
    expect(result.rows).toEqual([{offset_minutes:"330"}]);
  });
  it("rejects revoked, expired, mismatched and missing approval without moving the cursor",async()=>{
    const {owner,id}=await fixture();
    for(const change of ["status='REVOKED'","status='APPROVED',expires_at=now()-interval '1 second'",
      "expires_at=now()+interval '1 hour',params_hash=repeat('0',64)"]){
      await db.query("UPDATE approvals SET "+change+" WHERE user_id=$1",[owner]);
      expect(await claimDue(db,owner,id)).toEqual([]);
    }
    await db.query("UPDATE routine_versions SET approval_ref=NULL WHERE routine_id=$1",[id]);
    expect(await claimDue(db,owner,id)).toEqual([]);
    expect((await db.query("SELECT id FROM routines WHERE id=$1 AND version=1",[id])).rows).toHaveLength(1);
  });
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
    expect((await db.query("SELECT id FROM tasks WHERE user_id=$1 AND kind='ROUTINE_OCCURRENCE'",[owner])).rows).toEqual([]);
    for(const table of ["task_events","occurrences"])
      expect((await db.query("SELECT id FROM "+table+" WHERE user_id=$1",[owner])).rows).toEqual([]);
    await db.query("DELETE FROM outbox WHERE user_id=$1 AND event_key=$2",[owner,key]);
    expect(await claimDue(db,owner,id)).toHaveLength(1);
    expect((await db.query("SELECT status FROM occurrences WHERE routine_id=$1 ORDER BY scheduled_for",[id])).rows)
      .toEqual([{status:"QUEUED"},{status:"SKIPPED_LIMIT"},{status:"SKIPPED_LIMIT"}]);
    expect((await db.query("SELECT id FROM routines WHERE id=$1 AND next_due_at=$2::timestamptz+interval '3 minutes'",[id,startAt])).rows).toHaveLength(1);
  });
});
