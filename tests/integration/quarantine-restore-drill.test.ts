import {issueQuarantineReceipt} from "../../src/server/operations/quarantine-pending-review.js";
import {createRequire} from "node:module";
import {randomBytes,randomUUID} from "node:crypto";
import {describe,expect,it} from "vitest";
import type {AuthSql} from "../../src/server/auth/postgres.js";
import {createPrivateBackupCapsule,restorePlanDigest} from "../../src/server/operations/private-backup-capsule.js";
import {replayQuarantineMemoryRevocations,verifyQuarantineRevocations,type MemoryRevocationJournal} from "../../src/server/memory/revocation-journal.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const disposable="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==disposable)throw Error("DISPOSABLE_DB_REQUIRED");
type Db=AuthSql&{connect():Promise<void>;end():Promise<void>};
const {Client}=createRequire(import.meta.url)("pg") as {Client:new(x:{connectionString:string})=>Db};

describe.runIf(enabled)("isolated encrypted restore drill",()=>{
  it("replays a later deletion, preserves binary bytes and rejects stale verification after commit",async()=>{
    const name="dr_"+randomBytes(10).toString("hex");
    const admin=new Client({connectionString:disposable});
    const db=new Client({connectionString:disposable.replace(/aion_ci$/,name)});
    await admin.connect();
    try{
      await admin.query("CREATE DATABASE "+name);
      try{
        await db.connect();
        const ownerId=randomUUID(),memoryId=randomUUID(),sourceId=randomUUID(),keep=randomUUID();
        const scope={ownerId,sourceId:randomUUID(),snapshotId:randomUUID(),cutoffMs:1};
        const bytes=Buffer.from([0,255,65,10]);
        const archive=new Map<string,Uint8Array>();
        const capsule=createPrivateBackupCapsule({
          async create(k,v){if(archive.has(k))throw Error("DUPLICATE");archive.set(k,v);},
          async get(k){return archive.get(k)??null;}
        },randomBytes(32));
        const snapshot=await capsule.capture(scope,{async *readApproved(){
          yield {store:"POSTGRES",ref:"rows",bytes:Buffer.from(JSON.stringify([{id:memoryId,content:"forget"},{id:keep,content:"retain"}]))};
          yield {store:"BLOBS",ref:"object",bytes};
          yield {store:"JOURNAL",ref:"event",bytes:Buffer.from("settled")};
        }});
        const record={schemaVersion:1,ownerId,projectId:null,memoryId,version:2,category:"PERSONAL",type:"FACT",
          sensitivity:"NORMAL",sources:[{id:sourceId,version:"1"}]} as const;
        const journal:MemoryRevocationJournal={async list(){return [{...record,sources:[...record.sources]}];},
          async append(){throw Error("READ_ONLY");}};
        const plan={...scope,targetId:name,expiresMs:10,capsuleSha256:snapshot.capsuleSha256};
        const result=await capsule.restore(plan,{async consume(user,hash){
          return user===ownerId&&hash===restorePlanDigest(plan);
        }},{async beginEmptyQuarantine(){
          await db.query(`BEGIN;
            CREATE SCHEMA recovered;
            CREATE SCHEMA quarantine;
            CREATE TABLE quarantine.receipt(plan_hash text,dispatch_enabled boolean);
            CREATE TABLE quarantine.pending_review(id text);
            INSERT INTO quarantine.pending_review VALUES('uncertain');
            CREATE TABLE quarantine.parts(store text,ref text,data bytea,PRIMARY KEY(store,ref));
            CREATE TABLE quarantine.memory_revocations(count integer,sha256 text);
            CREATE TABLE recovered.memories(id uuid PRIMARY KEY,user_id uuid,project_id uuid,status text,content text,version int,updated_at timestamptz);
            CREATE TABLE recovered.memory_sources(id uuid,user_id uuid,memory_id uuid,source_type text,source_id text,source_version text,created_at timestamptz);
            CREATE TABLE recovered.messages(id uuid,user_id uuid,conversation_id uuid,project_id uuid,reply_to_id uuid);
            CREATE TABLE recovered.context_summaries(user_id uuid,project_id uuid,conversation_id uuid,source_manifest jsonb,valid boolean,content text);`);
          return {
            async put(s){await db.query("INSERT INTO quarantine.parts VALUES($1,$2,$3)",[s.store,s.ref,s.bytes]);},
            async read(store,ref){return (await db.query<{data:Buffer}>("SELECT data FROM quarantine.parts WHERE store=$1 AND ref=$2",[store,ref])).rows[0]?.data??null;},
            async abort(){await db.query("ROLLBACK");},
            async commitQuarantined(){
              await db.query(`INSERT INTO recovered.memories
                SELECT x.id,$1,NULL,'ACTIVE',x.content,1,now() FROM quarantine.parts p,
                jsonb_to_recordset(convert_from(p.data,'UTF8')::jsonb) AS x(id uuid,content text)
                WHERE p.store='POSTGRES'`,[ownerId]);
              await db.query("INSERT INTO recovered.context_summaries VALUES($1,NULL,NULL,$2,true,'stale')",
                [ownerId,JSON.stringify({messageIds:[sourceId]})]);
              expect((await db.query("SELECT id FROM recovered.memories WHERE status='ACTIVE'")).rows).toHaveLength(2);
              const seal=await replayQuarantineMemoryRevocations(db,ownerId,journal);
              await db.query("INSERT INTO quarantine.memory_revocations VALUES($1,$2)",[seal.count,seal.sha256]);
              await db.query("INSERT INTO quarantine.receipt VALUES($1,false)",[restorePlanDigest(plan)]);
              await db.query("COMMIT");
              await verifyQuarantineRevocations(db,ownerId,journal,seal);
              await issueQuarantineReceipt(db,restorePlanDigest(plan));
              expect((await db.query("SELECT dispatch_enabled,pending_review_count::int FROM quarantine.verified")).rows)
                .toEqual([{dispatch_enabled:false,pending_review_count:1}]);
              expect((await db.query("SELECT id FROM recovered.memories WHERE status='ACTIVE'")).rows).toEqual([{id:keep}]);
              expect((await db.query("SELECT valid,content FROM recovered.context_summaries")).rows).toEqual([{valid:false,content:""}]);
              expect((await db.query("SELECT data FROM quarantine.parts WHERE store='BLOBS'")).rows).toEqual([{data:bytes}]);
              await expect(verifyQuarantineRevocations(db,ownerId,{...journal,async list(){return [];}},seal)).rejects.toThrow("MEMORY_REVOCATION_SOURCE_CHANGED");
            }
          };
        }},()=>2);
        expect(result.dispatchEnabled).toBe(false);
        const seal=(await db.query<{count:number;sha256:string}>("SELECT * FROM quarantine.memory_revocations")).rows[0]!;
        await db.query("UPDATE recovered.context_summaries SET content='stale'");
        await expect(verifyQuarantineRevocations(db,ownerId,journal,seal)).rejects.toThrow("MEMORY_REVOCATION_PROJECTION_MISMATCH");
        await db.query("UPDATE recovered.context_summaries SET content=''");
        await db.query("UPDATE recovered.memories SET status='ACTIVE' WHERE id=$1",[memoryId]);
        await expect(verifyQuarantineRevocations(db,ownerId,journal,seal)).rejects.toThrow("MEMORY_REVOCATION_PROJECTION_MISMATCH");
      }finally{
        await db.end();
        await admin.query("DROP DATABASE "+name);
      }
    }finally{await admin.end();}
  },30000);
});
