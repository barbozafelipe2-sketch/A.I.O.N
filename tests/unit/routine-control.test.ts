import {afterEach,expect,it,vi} from "vitest";
import {issueCsrfToken} from "../../src/server/auth/session.js";
import control from "../../netlify/functions/routine-control.js";
import sweep from "../../netlify/functions/routine-sweep.js";

const mocks=vi.hoisted(()=>({auth:vi.fn(),change:vi.fn(),runtime:vi.fn()}));
vi.mock("../../src/server/http/handler.js",async importOriginal=>({
  ...await importOriginal<typeof import("../../src/server/http/handler.js")>(),requireSession:mocks.auth,
}));
vi.mock("../../src/server/routines/claim-due.js",()=>({setRoutineEnabled:mocks.change}));
vi.mock("../../src/server/http/runtime.js",()=>({getRuntime:mocks.runtime,RuntimeConfigError:class extends Error{}}));
afterEach(()=>{vi.resetAllMocks();vi.unstubAllEnvs();});

const id="5497fdd7-3690-45e2-a58c-ef1c4f2d446b";
const token=issueCsrfToken("fixture","session");
function post(action:string,csrf=token,body:unknown={expectedVersion:3}){
  return control(new Request("https://example.test/api/v1/routines/"+id+"/"+action,
    {method:"POST",headers:{"x-csrf-token":csrf},body:JSON.stringify(body)}));
}
function signedIn(reauthenticatedAt:number|null){
  mocks.auth.mockResolvedValue({authed:{principal:{userId:"owner"},session:{id:"session",reauthenticatedAt},
    rt:{authPool:{},config:{sessionSecret:"fixture"}}}});
}
it("requires a session and a valid CSRF token even for disable",async()=>{
  mocks.auth.mockResolvedValue({response:new Response(null,{status:401})});
  expect((await post("disable")).status).toBe(401);
  signedIn(null);
  expect((await post("disable","bad")).status).toBe(403);
  expect(mocks.change).not.toHaveBeenCalled();
});
it("reserves recent reauthentication for enable",async()=>{
  signedIn(null);
  mocks.change.mockResolvedValue({enabled:false,version:4});
  expect((await post("enable")).status).toBe(403);
  expect((await post("disable")).status).toBe(200);
  expect(mocks.change).toHaveBeenCalledTimes(1);
  expect(mocks.change).toHaveBeenCalledWith({},"owner",id,3,false,{});
});
it("rejects owner injection and reports conflicts",async()=>{
  signedIn(Date.now());
  expect((await post("enable",token,{expectedVersion:3,userId:"other"})).status).toBe(400);
  mocks.change.mockResolvedValue(null);
  expect((await post("enable")).status).toBe(409);
  expect(mocks.change).toHaveBeenCalledTimes(1);
});
it("does not open runtime storage with sweep off",async()=>{
  vi.stubEnv("AION_ROUTINE_SWEEP_ENABLED","0");
  await sweep();
  expect(mocks.runtime).not.toHaveBeenCalled();
});

it("requires session, CSRF and fresh reauthentication before approving a draft",async()=>{
  const {default:manage}=await import("../../netlify/functions/routine-manage.js");
  const request=(csrf:string)=>new Request("https://example.test/api/v1/routines/"+id+"/approve",
    {method:"POST",headers:{"x-csrf-token":csrf},body:"{}"});
  mocks.auth.mockResolvedValue({response:new Response(null,{status:401})});
  expect((await manage(request(token))).status).toBe(401);
  signedIn(null);
  expect((await manage(request("bad"))).status).toBe(403);
  expect((await manage(request(token))).status).toBe(403);
  signedIn(Date.now());
  expect((await manage(request(token))).status).toBe(400);
});

it("requires session and CSRF before mission creation and rejects unspecified objectives",async()=>{
  const {default:handle}=await import("../../netlify/functions/mission-history.js");
  const send=(csrf:string)=>handle(new Request("https://example.test/api/v1/missions",
    {method:"POST",headers:{"x-csrf-token":csrf},body:"{}"}));
  mocks.auth.mockResolvedValue({response:new Response(null,{status:401})});
  expect((await send(token)).status).toBe(401);
  signedIn(null);
  expect((await send("invalid")).status).toBe(403);
  expect((await send(token)).status).toBe(400);
});

it("protects manual admission and rejects invalid occurrence cursors",async()=>{
  const {default:handle}=await import("../../netlify/functions/routine-occurrences.js");
  const path="https://example.test/api/v1/routines/"+id;
  const send=(csrf:string)=>handle(new Request(path+"/run-now",{method:"POST",headers:{"x-csrf-token":csrf},
    body:JSON.stringify({expectedVersion:1,clientRequestId:id})}));
  mocks.auth.mockResolvedValue({response:new Response(null,{status:401})});
  expect((await send(token)).status).toBe(401);
  signedIn(null);
  expect((await send(token)).status).toBe(403);
  signedIn(Date.now());
  expect((await send("bad")).status).toBe(403);
  vi.stubEnv("AION_ROUTINE_WORKER_ENABLED","0");
  expect((await send(token)).status).toBe(503);
  expect((await handle(new Request(path+"/occurrences?before=bad"))).status).toBe(400);
});
