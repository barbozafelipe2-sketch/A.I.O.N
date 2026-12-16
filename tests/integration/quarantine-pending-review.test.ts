import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import {quarantinePendingReviewSql} from "../../src/server/operations/quarantine-pending-review.js";
const enabled=process.env.AION_AUTH_DB_TEST==="1";
const disposable="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==disposable)throw Error("DISPOSABLE_DB_REQUIRED");
type Client={connect():Promise<void>;query(sql:string):Promise<{rows:unknown[]}>;end():Promise<void>};
const {Client:Pg}=createRequire(import.meta.url)("pg") as {Client:new(x:{connectionString:string})=>Client};
describe.runIf(enabled)("quarantine unresolved effects visibility",()=>{
  it("keeps all outstanding holds visible without matching a foreign owner",async()=>{
    const db=new Pg({connectionString:disposable});
    await db.connect();
    try{
      await db.query(`
        BEGIN;
        CREATE SCHEMA recovered;
        CREATE SCHEMA quarantine;
        CREATE TABLE recovered.operations(id text,user_id text,status text);
        CREATE TABLE recovered.budget_reservations(id text,user_id text,operation_id text,status text);
        INSERT INTO recovered.operations VALUES
          ('terminal','owner','CONFIRMED'),('dispatch','owner','DISPATCHING'),('done','owner','RECONCILED');
        INSERT INTO recovered.budget_reservations VALUES
          ('uncertain','owner','terminal','UNCERTAIN'),('held','owner','missing','HELD'),
          ('foreign','other','terminal','HELD'),('settled','owner','done','SETTLED');
      `);
      await db.query(quarantinePendingReviewSql);
      expect((await db.query("SELECT * FROM quarantine.pending_review ORDER BY reservation_id NULLS LAST")).rows).toEqual([
        {id:null,status:null,reservation_id:"foreign",reservation_status:"HELD"},
        {id:null,status:null,reservation_id:"held",reservation_status:"HELD"},
        {id:"terminal",status:"CONFIRMED",reservation_id:"uncertain",reservation_status:"UNCERTAIN"},
        {id:"dispatch",status:"DISPATCHING",reservation_id:null,reservation_status:null},
      ]);
    }finally{try{await db.query("ROLLBACK");}finally{await db.end();}}
  });
});
