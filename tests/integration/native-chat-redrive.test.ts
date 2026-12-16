import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {redriveLostWakes} from "../../src/server/queue/hosted-queue.js";
import {makeNativeChatSender,readNativeChatWake} from "../../src/server/queue/native-chat-transport.js";
import {ChatOutbox} from "../../src/server/queue/outbox.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const disposable="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==disposable)throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};

describe.runIf(enabled)("native chat wake acknowledgement and redrive",()=>{
  it("resends the same versioned wake after accepted delivery is lost; obsolete versions do not redrive",async()=>{
    const db=new Pg({connectionString:disposable});
    try{
      const [u,c,m,t,o]=Array.from({length:5},()=>randomUUID());
      await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$1::uuid::text,'Fixture','ACTIVE')",[u]);
      await db.query("INSERT INTO conversations(id,user_id,kind) VALUES($1,$2,'MAIN')",[c,u]);
      await db.query("INSERT INTO messages(id,user_id,conversation_id,role,status,seq,content_text) VALUES($1,$2,$3,'USER','RECEIVED',1,'fixture')",[m,u,c]);
      await db.query("INSERT INTO tasks(id,user_id,conversation_id,source_message_id,kind,title,objective,acceptance,status) VALUES($1,$2,$3,$4,'CHAT','Fixture','Fixture','{}','QUEUED')",[t,u,c,m]);
      await db.query("INSERT INTO outbox(id,user_id,event_key,event_type,aggregate_id,payload) VALUES($1,$2,$1::uuid::text,'CHAT_ACCEPTED',$3,'{}')",[o,u,t]);
      const flags={AION_NATIVE_CHAT_BACKGROUND_ENABLED:"1",AION_HOSTED_CHAT_RECOVERY_ENABLED:"1",AION_NATIVE_CHAT_BACKGROUND_KEY:"c".repeat(64)};
      const inbox:Request[]=[];
      const send=makeNativeChatSender("https://fixture.invalid",flags,async(url,options)=>{
        inbox.push(new Request(url,options));
        return new Response(null,{status:202});
      });
      const outbox=new ChatOutbox(db,"test");
      expect(await outbox.publishOne(u!,send,t)).toBe("PUBLISHED");
      const first=await readNativeChatWake(inbox[0]!,flags);
      expect(first).toEqual({schemaVersion:1,eventId:o,taskId:t,expectedVersion:1,environment:"test"});
      expect(await redriveLostWakes(db,u!)).toBe(0);
      const age=()=>db.query("UPDATE outbox SET published_at=clock_timestamp()-interval '4 minutes' WHERE id=$1",[o]);
      await age();
      expect(await redriveLostWakes(db,u!)).toBe(1);
      expect(await outbox.publishOne(u!,send,t)).toBe("PUBLISHED");
      expect(await readNativeChatWake(inbox[1]!,flags)).toEqual(first);
      expect((await db.query("SELECT count(*)::int AS total,max(delivery_count)::int AS deliveries FROM outbox WHERE aggregate_id=$1",[t])).rows)
        .toEqual([{total:1,deliveries:2}]);
      expect((await db.query("SELECT status FROM tasks WHERE id=$1",[t])).rows).toEqual([{status:"QUEUED"}]);
      await age();
      await db.query("UPDATE tasks SET version=2 WHERE id=$1",[t]);
      expect(await redriveLostWakes(db,u!)).toBe(0);
      expect(await outbox.publishOne(u!,send,t)).toBe("EMPTY");
      expect(inbox).toHaveLength(2);
    }finally{await db.end();}
  });
});
