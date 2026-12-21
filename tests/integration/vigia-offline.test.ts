import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,it,expect} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {manageRoutine} from "../../src/server/routines/manage.js";
import {setRoutineEnabled,claimDue} from "../../src/server/routines/claim-due.js";
import {historyOperation,historyObjective,historyCriterion} from "../../src/shared/history-contract.js";
import {createHistoryMission,readHistoryMission} from "../../src/server/missions/history.js";
import {readHistoryResults} from "../../src/server/routines/vigia.js";
import {runLocalTick} from "../../src/server/routines/tick.js";
import {projectRepository} from "../../src/server/projects/repository.js";
import {createCognitiveMission} from "../../src/server/missions/cognitive-mission.js";
import {dispatchCoreTurn} from "../../src/server/queue/core-dispatch.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const connectionString="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==connectionString)throw Error("DISPOSABLE_DB_REQUIRED");
const {Pool}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>AuthPool&{end():Promise<void>}};

describe.runIf(enabled)("local offline rehearsal, no hosted scheduler",()=>{
  it("retires the creator, runs two missions and one future routine, then reads on a new connection",async()=>{
    const owner=randomUUID(),writer=new Pool({connectionString});
    let id:string;
    const tasks:string[]=[];
    try{
      await writer.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Offline','ACTIVE')",[owner,owner]);
      await writer.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES($1,true,'fixture')",[owner]);
      const {rows:[clock]}=await writer.query<{now:Date}>("SELECT clock_timestamp() AS now");
      const startAt=new Date(clock!.now.getTime()+2000).toISOString();
      const draft=await manageRoutine(writer,owner,null,"create",{clientRequestId:randomUUID(),name:"Offline count",confirmScope:true,
        spec:{operation:historyOperation,objective:historyObjective,acceptanceCriteria:[historyCriterion],scope:{read:true},
          latePolicy:"SKIP",maxLatenessSeconds:300,schedule:{schemaVersion:1,kind:"ONCE",timezone:"UTC",startAt}}});
      if(!draft)throw Error("DRAFT_MISSING");
      id=draft.id;
      await manageRoutine(writer,owner,id,"approve",{clientRequestId:randomUUID(),confirmScope:true,expectedVersion:1,
        expiresAt:new Date(clock!.now.getTime()+3600000).toISOString(),revisionId:draft.revisionId,specHash:draft.specHash});
      expect(await setRoutineEnabled(writer,owner,id,2,true)).toMatchObject({enabled:true});
      for(const objective of ["Audit routine history by status","Audit routine history by occurrence type"]){
        const task=await createHistoryMission(writer,owner,{clientRequestId:randomUUID(),objective,authorizedScope:{routineId:id,read:true}});
        if(!task)throw Error("MISSION_MISSING");
        tasks.push(task);
      }
      expect((await writer.query("SELECT id FROM routines WHERE id=$1 AND next_due_at>clock_timestamp()",[id])).rows).toHaveLength(1);
    }finally{await writer.end();}
    await new Promise(resolve=>setTimeout(resolve,2100));
    const worker=new Pool({connectionString});
    try{
      const flags={routines:true,missions:true};
      const first=await runLocalTick(worker,owner,flags);
      expect(first.queued).toBe(1);
      // Force a replay of the same nominal slot as after a cursor rollback.
      await worker.query("UPDATE routines SET next_due_at=(SELECT scheduled_for FROM occurrences WHERE routine_id=$1) WHERE id=$1",[id]);
      expect(await Promise.all(Array.from({length:20},()=>claimDue(worker,owner,id)))).toEqual(Array.from({length:20},()=>[]));
      await runLocalTick(worker,owner,flags);
      await runLocalTick(worker,owner,flags);
    }finally{await worker.end();}
    const reader=new Pool({connectionString});
    try{
      const receipts=await readHistoryResults(reader,owner,id);
      expect(receipts).toMatchObject([{count:"0"}]);
      for(const task of tasks)expect(await readHistoryMission(reader,owner,task)).toMatchObject({status:"COMPLETED",result:{total:"1"}});
      const {rows}=await reader.query(`SELECT
        (SELECT count(*)::int FROM occurrences WHERE user_id=$1) slots,
        (SELECT count(*)::int FROM tasks WHERE user_id=$1 AND kind='ROUTINE_OCCURRENCE') jobs,
        (SELECT count(*)::int FROM task_events WHERE user_id=$1 AND to_status='COMPLETED') completions,
        (SELECT count(*)::int FROM cost_ledger WHERE user_id=$1) charges,
        (SELECT count(*)::int FROM operations WHERE user_id=$1) operations`,[owner]);
      expect(rows).toEqual([{slots:1,jobs:1,completions:3,charges:0,operations:0}]);
    }finally{await reader.end();}
  },20000);
  it("closes an expired mission with an undispatched child without a wake or a charge",async()=>{
    const owner=randomUUID(),db=new Pool({connectionString});
    try{
      await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Deadline fixture','ACTIVE')",[owner,owner]);
      await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES($1,true,'fixture')",[owner]);
      const mission=await createCognitiveMission(db,owner,{clientRequestId:randomUUID(),title:"Deadline fixture",objective:"Write a short plan",criteria:["Return a plan"],approve:true,deadlineAt:new Date(Date.now()+60000).toISOString()});
      if(!mission)throw Error("MISSION_MISSING");
      const calls:string[]=[];
      const turn=()=>dispatchCoreTurn({pool:db,ownerSub:owner,env:{AION_ROUTINE_SWEEP_ENABLED:"1",AION_COGNITIVE_MISSIONS_ENABLED:"1"},publishChat:async id=>{calls.push(id);return "PUBLISHED" as const;}});
      expect(await turn()).toMatchObject({advanced:1,failed:0});
      await db.query("UPDATE tasks SET deadline_at=clock_timestamp()-interval '1 second' WHERE user_id=$1 AND id=$2",[owner,mission]);
      expect(await turn()).toMatchObject({advanced:1,failed:0});
      expect(await turn()).toMatchObject({advanced:0,failed:0});
      expect(calls).toEqual([]);
      const {rows}=await db.query("SELECT kind,status,reason_code FROM tasks WHERE user_id=$1 AND (id=$2 OR root_task_id=$2) ORDER BY kind",[owner,mission]);
      expect(rows).toEqual([{kind:"CHAT",status:"CANCELLED",reason_code:"MISSION_DEADLINE_BEFORE_DISPATCH"},{kind:"MISSION",status:"PARTIAL",reason_code:"MISSION_DEADLINE_REACHED"}]);
      expect((await db.query("SELECT id FROM operations WHERE user_id=$1",[owner])).rows).toEqual([]);
      expect((await db.query("SELECT id FROM cost_ledger WHERE user_id=$1",[owner])).rows).toEqual([]);
    }finally{await db.end();}
  },20000);
  it("wakes an authorized cognitive mission child in its active project",async()=>{
    const owner=randomUUID(),db=new Pool({connectionString});
    try{
      await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Project mission fixture','ACTIVE')",[owner,owner]);
      await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES($1,true,'fixture')",[owner]);
      const repo=projectRepository(db,owner);
      const project=await repo.create({name:"Mission project",slug:"mission-project",description:""});
      if(!project)throw Error("PROJECT_MISSING");
      const mission=await createCognitiveMission(db,owner,{clientRequestId:randomUUID(),title:"Project plan",objective:"Summarize the project notes",criteria:["Return a short plan"],approve:true,projectId:project.id});
      if(!mission)throw Error("MISSION_MISSING");
      const calls:string[]=[];
      const publishChat=async(id:string)=>{calls.push(id);return "PUBLISHED" as const;};
      const env={AION_ROUTINE_SWEEP_ENABLED:"1",AION_PROJECTS_ENABLED:"1",AION_PROJECT_CHAT_EXECUTION_ENABLED:"1",AION_COGNITIVE_MISSIONS_ENABLED:"1"};
      const turn=(overrides:Record<string,string>={})=>dispatchCoreTurn({pool:db,ownerSub:owner,env:{...env,...overrides},publishChat});
      expect(await turn()).toMatchObject({advanced:1,failed:0});
      const {rows:[child]}=await db.query<{id:string;project_id:string}>("SELECT id,project_id FROM tasks WHERE user_id=$1 AND root_task_id=$2 AND kind='CHAT'",[owner,mission]);
      expect(child?.project_id).toBe(project.id);
      expect(await turn({AION_PROJECT_CHAT_EXECUTION_ENABLED:"0"})).toMatchObject({wake:"EMPTY",failed:0});
      expect(calls).toEqual([]);
      expect(await turn()).toMatchObject({wake:"PUBLISHED",failed:0});
      expect(calls).toEqual([child?.id]);
      expect(await repo.patch(project.id,{expectedVersion:project.version,fields:{status:"ARCHIVED"}})).toMatchObject({kind:"UPDATED"});
      expect(await turn()).toMatchObject({wake:"EMPTY",failed:0});
      expect(calls).toEqual([child?.id]);
    }finally{await db.end();}
  },20000);
});
