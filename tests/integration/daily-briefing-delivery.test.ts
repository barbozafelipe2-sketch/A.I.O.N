import {randomBytes,randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {makeChatHistory} from "../../src/server/chat/history.js";
import {deliverDailyBriefing,readDailyBriefingPreference,setDailyBriefingPreference} from "../../src/server/operations/daily-briefing-delivery.js";

const enabled=process.env.AION_BRIEFING_PG_TEST==="1";
const connectionString=process.env.DATABASE_URL??"";
const disposable=/^postgres:\/\/postgres:[a-f0-9]{48}@127\.0\.0\.1:\d{4,5}\/aion_briefing_fixture$/;
if(enabled&&(!disposable.test(connectionString)||process.env.AION_AUTH_DB_TEST!=="1"))throw Error("DISPOSABLE_BRIEFING_DB_REQUIRED");
const {Pool}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>AuthPool&{end():Promise<void>}};
const eight=Date.parse("2026-03-08T12:00:00Z");
const nextDay=eight+24*3600000;

describe.runIf(enabled)("daily briefing, disposable PostgreSQL",()=>{
  it("persists one private system message and receipt across concurrent ticks and reopening",async()=>{
    const owner=randomUUID(),other=randomUUID(),pool=new Pool({connectionString});
    const key=randomBytes(32);
    let messageId:string;
    try{
      for(const id of [owner,other]){
        await pool.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Offline','ACTIVE')",[id,id]);
        await pool.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES($1,true,'fixture')",[id]);
        await pool.query("INSERT INTO conversations(user_id,kind) VALUES($1,'MAIN')",[id]);
      }
      expect(await readDailyBriefingPreference(pool,owner)).toBe(false);
      expect(await deliverDailyBriefing(pool,owner,eight)).toEqual({status:"NOT_ELIGIBLE"});
      expect(await setDailyBriefingPreference(pool,owner,true)).toBe(true);
      await pool.query("UPDATE user_settings SET notification_preferences=notification_preferences || '{\"unrelated\":true}' WHERE user_id=$1",[owner]);
      expect(await setDailyBriefingPreference(pool,owner,true)).toBe(true);
      expect((await pool.query<{preserved:boolean}>("SELECT notification_preferences->'unrelated'='true'::jsonb AS preserved FROM user_settings WHERE user_id=$1",[owner])).rows[0]?.preserved).toBe(true);
      const out=await Promise.all(Array.from({length:8},()=>deliverDailyBriefing(pool,owner,eight)));
      const success=out.filter(x=>x.status==="DELIVERED");
      expect(success).toHaveLength(1);
      if(success[0]?.status!=="DELIVERED")throw Error("FIXTURE_RESULT_MISSING");
      messageId=success[0].messageId;
      expect(out.filter(x=>x.status==="ALREADY_RECORDED")).toHaveLength(7);
      expect((await pool.query("SELECT 1 FROM delivery_receipts WHERE user_id=$1 AND resource_id=$2 AND status='DELIVERED'",[owner,messageId])).rows).toHaveLength(1);
      expect((await pool.query("SELECT 1 FROM conversation_events WHERE user_id=$1 AND entity_id=$2",[owner,messageId])).rows).toHaveLength(1);
      expect((await pool.query("SELECT 1 FROM tasks WHERE user_id=$1",[owner])).rows).toHaveLength(0);
    }finally{await pool.end();}

    const reopened=new Pool({connectionString});
    try{
      const history=async(userId:string)=>makeChatHistory({
        db:reopened,authenticate:async()=>({userId}),cursorKey:key,
      })(new Request("https://fixture.invalid/api/v1/chat/history"));
      expect((await (await history(owner)).json() as {messages:unknown[]}).messages).toMatchObject([
        {id:messageId,role:"SYSTEM_EVENT",status:"COMPLETE",contentText:expect.stringContaining("Briefing diário")},
      ]);
      expect((await (await history(other)).json() as {messages:unknown[]}).messages).toEqual([]);
      await reopened.query("UPDATE system_controls SET dispatch_enabled=false WHERE user_id=$1",[owner]);
      expect(await deliverDailyBriefing(reopened,owner,nextDay)).toEqual({status:"NOT_ELIGIBLE"});
      await reopened.query("UPDATE system_controls SET dispatch_enabled=true WHERE user_id=$1",[owner]);
      expect(await setDailyBriefingPreference(reopened,owner,false)).toBe(true);
      expect(await deliverDailyBriefing(reopened,owner,nextDay)).toEqual({status:"NOT_ELIGIBLE"});
      expect((await reopened.query("SELECT id FROM delivery_receipts WHERE user_id=$1",[owner])).rows).toHaveLength(1);
    }finally{await reopened.end();}
  });
});
