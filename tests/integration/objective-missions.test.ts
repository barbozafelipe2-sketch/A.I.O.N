import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {createObjectiveMission,replanObjectiveMission,resumeObjectiveMission} from "../../src/server/missions/objective-missions.js";

// PG-gated like the other integration suites: runs only with AION_AUTH_DB_TEST=1
// against the local CI database (see run-local-mission-proof.sh).
const enabled=process.env.AION_AUTH_DB_TEST==="1",uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};

const plan={schemaVersion:1,steps:[
  {key:"research",kind:"COGNITIVE",dependsOn:[],priority:2},
  {key:"draft",kind:"COGNITIVE",dependsOn:["research"],priority:5},
  {key:"verify",kind:"VERIFY",dependsOn:["draft"]},
]};

describe.runIf(enabled)("objective missions (F04)",()=>{
  it("creates, resumes and replans without repeating completed steps",async()=>{
    const db=new Pg({connectionString:uri}),owner=randomUUID();
    try{
      await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Objective fixture','ACTIVE')",[owner,owner]);
      const request={clientRequestId:randomUUID(),title:"Ship the report",objective:"Produce the report",
        acceptance:["Report delivered"],plan,priority:4};
      const task=await createObjectiveMission(db,owner,request);
      expect(task).toBeTruthy();
      // Idempotent admission: the same client request returns the same task.
      expect(await createObjectiveMission(db,owner,request)).toBe(task);
      const view=await resumeObjectiveMission(db,owner,task!);
      expect(view?.nextSteps.map(s=>s.key)).toEqual(["research"]);
      // Mark research done, then replan the remainder.
      await db.query("UPDATE steps SET status='DONE',output_ref='out:1' WHERE user_id=$1 AND task_id=$2 AND step_key='v1_research'",[owner,task]);
      const replanned=await replanObjectiveMission(db,owner,task!,{clientRequestId:randomUUID(),replacement:{
        schemaVersion:1,steps:[
          {key:"draft2",kind:"COGNITIVE",dependsOn:["research"],priority:4},
          {key:"verify",kind:"VERIFY",dependsOn:["draft2"]},
        ]}});
      expect(replanned).toBe(task);
      const after=await resumeObjectiveMission(db,owner,task!);
      expect(after?.planVersion).toBe(2);
      expect(after?.completedKeys).toEqual(["research"]);
      expect(after?.nextSteps.map(s=>s.key)).toEqual(["draft2"]);
      // The carried step kept its output reference and DONE status.
      const {rows}=await db.query("SELECT status,output_ref FROM steps WHERE user_id=$1 AND task_id=$2 AND step_key='v2_research'",[owner,task]);
      expect(rows).toEqual([{status:"DONE",output_ref:"out:1"}]);
      // Another owner sees nothing.
      expect(await resumeObjectiveMission(db,randomUUID(),task!)).toBeNull();
    } finally { await db.end(); }
  });
});
