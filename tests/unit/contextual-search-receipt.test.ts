import {createHash} from "node:crypto";
import {describe,expect,it,vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {nativeSearchGrant,readNativeSearchAnchor,openMissionSearchEvidence} from "../../src/server/queue/approved-external-read.js";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
const id="11111111-1111-4111-8111-111111111111";
const session={id,expiresAt:Date.now()+60000};
const consent=nativeSearchGrant("And tomorrow?",session)!;
const query="Miami restaurants tomorrow";
const text=JSON.stringify({action:"web.publicSearch",trust:"UNTRUSTED_EXTERNAL_DATA",result:{status:"SOURCES_AVAILABLE",sources:[{url:"https://example.com"}]}});
const saved={text,hash:sha(text),credentialHash:"a".repeat(64),query};
const row={task_id:id,value:consent,payload_hash:sha(JSON.stringify({consent,query})),response_ref:JSON.stringify(saved)};
const db=(value:unknown)=>({query:vi.fn().mockResolvedValue({rows:[value]})} as unknown as AuthPool);
const scope={userId:id,conversationId:id,beforeSeq:3,sessionId:id};
describe("contextual receipt",()=>{
  it("reuses the actual search and mission evidence without dispatch",async()=>{
    expect(await readNativeSearchAnchor(db(row),scope)).toEqual({taskId:id,query});
    expect(await openMissionSearchEvidence(db(row),id,id,saved.hash)).toBe(text);
  });
  it("accepts legacy receipt but denies tampering and different sessions",async()=>{
    const legacy={...row,payload_hash:sha(JSON.stringify(consent)),response_ref:JSON.stringify({...saved,query:undefined})};
    expect(await readNativeSearchAnchor(db(legacy),scope)).toEqual({taskId:id,query:consent.input.query});
    expect(await readNativeSearchAnchor(db({...row,response_ref:JSON.stringify({...saved,query:"Miami hotels tomorrow"})}),scope)).toBeNull();
    expect(await readNativeSearchAnchor(db(row),{...scope,sessionId:"different"})).toBeNull();
    expect(await openMissionSearchEvidence(db(row),id,id,"f".repeat(64))).toBeNull();
  });
});
