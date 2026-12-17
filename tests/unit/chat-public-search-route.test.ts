import {beforeEach,describe,expect,it,vi} from "vitest";
const f=vi.hoisted(()=>({
  recent:vi.fn(),owner:vi.fn(),ready:vi.fn(),csrf:vi.fn(),reauth:vi.fn(),run:vi.fn(),auth:vi.fn(),
}));
vi.mock("../../src/server/http/handler.js",()=>({
  safeHandler:(_path:string,fn:(req:Request)=>Promise<Response>)=>fn,
  newRequestId:()=>"request-fixture",
  requireSession:f.auth,
  ok:(data:unknown)=>Response.json({data}),
  fail:(status:number,code:string)=>Response.json({error:{code}},{status}),
}));
vi.mock("../../src/server/auth/session.js",()=>({verifyCsrfToken:f.csrf,hasRecentReauth:f.reauth}));
vi.mock("../../src/server/auth/identity.js",()=>({lookupOwner:f.owner}));
vi.mock("../../src/server/integrations/search/transport.js",()=>({searchConfig:f.ready}));
vi.mock("../../src/server/integrations/search/service.js",()=>({
  executeFromChat:f.run,execute:vi.fn(),quote:vi.fn(),recent:f.recent,sources:vi.fn(),recoverSearch:vi.fn(),
}));
import handler from "../../netlify/functions/public-search.js";
const call=(query:string)=>{
  const request=new Request("https://example.invalid/api/v1/public-search",{method:"POST",
    headers:{"content-type":"application/json"},body:JSON.stringify({action:"chat-search",
      id:"b39b3c47-aad1-470c-b86b-ce7d5da825e5",query})});
  return (handler as unknown as (request:Request)=>Promise<Response>)(request);
};
beforeEach(()=>{
  vi.resetAllMocks();
  f.auth.mockResolvedValue({authed:{principal:{userId:"fixture-user"},session:{id:"fixture-session"},
    rt:{authPool:{},config:{ownerGoogleSub:"fixture-owner",sessionSecret:"fixture",budget:{}}}}});
  f.ready.mockReturnValue({});
  f.csrf.mockReturnValue(true);
  f.owner.mockResolvedValue(true);
  f.reauth.mockReturnValue(false);
  f.run.mockImplementation((_ctx:unknown,_query:string,id:string)=>Promise.resolve(id));
});
describe("auto web search entry point",()=>{
  it("passes only the public query and the same receipt within the owner account",async()=>{
    expect((await call("/web eventos em Miami")).status).toBe(200);
    expect(f.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({user:"fixture-user",limits:{}}),
      "eventos em Miami","b39b3c47-aad1-470c-b86b-ce7d5da825e5");
    expect(f.reauth).not.toHaveBeenCalled();
  });
  it.each([["csrf",403],["owner",403],["ready",503]] as const)("does not dispatch when %s is missing",async(guard,status)=>{
    f[guard].mockReturnValue(false);
    expect((await call("O que tem pra fazer hoje em Miami?")).status).toBe(status);
    expect(f.run).not.toHaveBeenCalled();
  });
  it.each(["Quais eventos da minha agenda hoje?", "/web api_key demo", "What events are on my calendar today?"])("blocks private context before dispatch: %s", async query=>{
    expect((await call(query)).status).toBe(400);
    expect(f.run).not.toHaveBeenCalled();
  });
  it("rejects a private or non-search turn even if sent straight to the route",async()=>{
    expect((await call("O que tem nos meus arquivos hoje?")).status).toBe(400);
    expect(f.run).not.toHaveBeenCalled();
  });
});

it("looks up one receipt without executing another search",async()=>{
  const id="b39b3c47-aad1-470c-b86b-ce7d5da825e5";
  const get=(query:string)=>(handler as unknown as (request:Request)=>Promise<Response>)(new Request("https://example.invalid/api/v1/public-search?"+query));
  f.recent.mockResolvedValue([{id,status:"COMPLETED"}]);
  expect((await get("receipt="+id)).status).toBe(200);
  expect((await get("receipt="+id+"&id="+id)).status).toBe(400);
  expect((await get("receipt=invalid")).status).toBe(400);
  expect(f.recent).toHaveBeenCalledExactlyOnceWith({},"fixture-user",id);
  expect(f.run).not.toHaveBeenCalled();
});
