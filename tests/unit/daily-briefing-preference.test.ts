import {afterEach,describe,expect,it,vi} from "vitest";
import {issueCsrfToken} from "../../src/server/auth/session.js";
import preference from "../../netlify/functions/daily-briefing-preference.js";

const mock=vi.hoisted(()=>({authenticate:vi.fn(),read:vi.fn(),write:vi.fn()}));
vi.mock("../../src/server/http/handler.js",()=>({
  requireSession:mock.authenticate,
  safeHandler:(_path:string,handler:(req:Request)=>Promise<Response>)=>handler,
  newRequestId:()=>"fixture-request",
  ok:(value:unknown)=>Response.json(value),
  fail:(status:number,code:string)=>Response.json({code},{status}),
}));
vi.mock("../../src/server/operations/daily-briefing-delivery.js",async load=>({
  ...(await load<typeof import("../../src/server/operations/daily-briefing-delivery.js")>()),
  readDailyBriefingPreference:mock.read,setDailyBriefingPreference:mock.write,
}));

const url="https://fixture.invalid/api/v1/preferences/daily-briefing";
const secret="fixture-secret";
const csrf=issueCsrfToken(secret,"fixture-session");
function sign(reauthenticatedAt:number|null){
  mock.authenticate.mockResolvedValue({authed:{
    principal:{userId:"fixture-owner"},session:{id:"fixture-session",reauthenticatedAt},
    rt:{authPool:{},config:{sessionSecret:secret}},
  }});
  mock.write.mockResolvedValue(true);
}
function post(body:unknown,token=csrf){
  return preference(new Request(url,{method:"POST",headers:{"x-csrf-token":token},body:JSON.stringify(body)}));
}
afterEach(()=>{vi.unstubAllEnvs();vi.resetAllMocks();});
describe("daily briefing consent route",()=>{
  it("never persists a setting for unauthenticated, expired, or wrong-session requests",async()=>{
    mock.authenticate.mockResolvedValue({response:Response.json({}, {status:401})});
    expect((await post({enabled:true})).status).toBe(401);
    sign(null);
    vi.stubEnv("AION_DAILY_BRIEFING_ENABLED","1");
    vi.stubEnv("AION_ROUTINE_SWEEP_ENABLED","1");
    expect((await post({enabled:true},"wrong")).status).toBe(403);
    expect((await post({enabled:true})).status).toBe(403);
    expect(mock.write).not.toHaveBeenCalled();
  });
  it("accepts a fresh opt-in only when available, and allows a later opt-out",async()=>{
    sign(Date.now());
    vi.stubEnv("AION_DAILY_BRIEFING_ENABLED","0");
    vi.stubEnv("AION_ROUTINE_SWEEP_ENABLED","1");
    expect((await post({enabled:true})).status).toBe(503);
    vi.stubEnv("AION_DAILY_BRIEFING_ENABLED","1");
    expect((await post({enabled:true})).status).toBe(200);
    expect(mock.write).toHaveBeenLastCalledWith({},"fixture-owner",true);
    sign(null);
    vi.stubEnv("AION_DAILY_BRIEFING_ENABLED","0");
    expect((await post({enabled:false})).status).toBe(200);
    expect(mock.write).toHaveBeenLastCalledWith({},"fixture-owner",false);
  });
  it("does not accept another owner, or oversized requests",async()=>{
    sign(Date.now());
    expect((await post({enabled:false,userId:"other"})).status).toBe(400);
    expect((await post({enabled:false,ignored:"x".repeat(300)})).status).toBe(413);
    expect(mock.write).not.toHaveBeenCalled();
  });
});
