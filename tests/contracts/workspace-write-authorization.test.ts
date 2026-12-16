import {describe,expect,it,vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {executeWorkspaceWrite,prepareWorkspaceWrite} from "../../src/server/integrations/workspace/hosted-write.js";
import {requestJson} from "../../src/server/integrations/hosted-read.js";

vi.mock("../../src/server/integrations/hosted-read.js",async importOriginal=>{
  const actual=await importOriginal<typeof import("../../src/server/integrations/hosted-read.js")>();
  return {...actual,requestJson:vi.fn()};
});

const scope={userId:"owner-fixture",sessionId:"session-fixture",secret:"fixture-secret"};
const input={action:"docs.appendText",fileId:"fixture_document",text:"New paragraph"} as const;
function fixture(revokedDuringRead:boolean){
  let revisionRead=false, written=false;
  const provider=vi.mocked(requestJson);
  provider.mockReset();
  provider.mockImplementation(async(url,init)=>{
    if(init.method==="POST"){
      written=true;
      return {status:200,body:{documentId:input.fileId,replies:[{}],writeControl:{requiredRevisionId:"fixture_written_revision"}}} as Awaited<ReturnType<typeof requestJson>>;
    }
    const href=String(url);
    if(href.includes("docs.googleapis.com")){
      revisionRead=true;
      return {status:200,body:{documentId:input.fileId,revisionId:written?"fixture_written_revision":"fixture_revision",
        body:{content:[{endIndex:written?2+input.text.length:2,paragraph:{elements:[{textRun:{content:written?input.text+"\n":"\n"}}]}}]}}} as Awaited<ReturnType<typeof requestJson>>;
    }
    return {status:200,body:{id:input.fileId,mimeType:"application/vnd.google-apps.document",trashed:false,ownedByMe:true,shared:false,capabilities:{canEdit:true}}} as Awaited<ReturnType<typeof requestJson>>;
  });
  const query=vi.fn(async(sql:string)=>{
    if(sql.includes("FOR UPDATE OF c"))return {rows:[{user_id:scope.userId}]};
    if(sql.includes("count(*)"))return {rows:[{n:0}]};
    if(sql.includes("SELECT 1 FROM system_controls"))return {rows:revokedDuringRead&&revisionRead?[]:[{}]};
    if(sql.includes("UPDATE api_idempotency"))return {rows:[{request_id:"fixture"}]};
    return {rows:[]};
  });
  return {provider,query,pool:{query,connect:async()=>({query,release:()=>undefined})} as unknown as AuthPool};
}

describe("Google Docs write authorization after loading the document revision",()=>{
  it("denies a write if owner dispatch is no longer authorized after the read",async()=>{
    const {provider,query,pool}=fixture(true);
    await expect(executeWorkspaceWrite(pool,scope,prepareWorkspaceWrite(scope,input),async()=>"fixture-oauth")).rejects.toThrow("DENIED");
    expect(provider.mock.calls.map(([,init])=>init.method)).toEqual(["GET","GET"]);
    expect(query.mock.calls.some(([sql])=>sql.includes("UPDATE api_idempotency"))).toBe(true);
  });
  it("writes once and retains the revision requirement when dispatch stays authorized",async()=>{
    const {provider,pool}=fixture(false);
    await expect(executeWorkspaceWrite(pool,scope,prepareWorkspaceWrite(scope,input),async()=>"fixture-oauth")).resolves.toMatchObject({state:"CONFIRMED"});
    expect(provider.mock.calls.map(([,init])=>init.method)).toEqual(["GET","GET","POST","GET"]);
    expect(JSON.parse(String(provider.mock.calls[2]?.[1].body))).toMatchObject({writeControl:{requiredRevisionId:"fixture_revision"}});
  });
});
