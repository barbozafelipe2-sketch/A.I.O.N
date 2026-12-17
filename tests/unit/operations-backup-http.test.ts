import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {issueCsrfToken} from "../../src/server/auth/session.js";
import handler from "../../netlify/functions/operations-backup.js";

const f=vi.hoisted(()=>({auth:vi.fn(),run:vi.fn()}));
vi.mock("../../src/server/http/handler.js",()=>({
  requireSession:f.auth,
  safeHandler:(_path:string,fn:(req:Request)=>Promise<Response>)=>fn,
  newRequestId:()=>"fixture-request",
  ok:(data:unknown)=>Response.json({data}),
  fail:(status:number,code:string,message:string)=>Response.json({code,message},{status}),
}));
vi.mock("../../src/server/operations/backup-automation.js",()=>({
  composeHostedBackup:()=>({}),runBackupAutomation:f.run,
}));
const origin="https://fixture.invalid", secret="fixture", sessionId="fixture-session";
function post(){
  return handler(new Request(origin+"/api/v1/operations/backup",{method:"POST",headers:{
    origin,"x-csrf-token":issueCsrfToken(secret,sessionId),
  }}));
}
beforeEach(()=>{
  vi.stubEnv("AION_BACKUP_ENABLED","1");
  f.auth.mockResolvedValue({authed:{rt:{authPool:{},config:{appOrigin:origin,sessionSecret:secret}},session:{id:sessionId}}});
});
afterEach(()=>{vi.unstubAllEnvs();vi.resetAllMocks();});
describe("manual inventory status",()=>{
  it("returns 200 when a capture is not due",async()=>{
    f.run.mockResolvedValue({ran:false,reason:"NOT_DUE"});
    const response=await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({data:{ran:false,reason:"NOT_DUE",stored:false}});
  });
  it("returns 200 for a valid stored metadata inventory, not a restorable backup",async()=>{
    f.run.mockResolvedValue({ran:true,snapshotId:"fixture-snapshot",backup:{stored:true,problems:[],manifest:{manifestHash:"fixture-hash"}}});
    const response=await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({data:{stored:true,snapshotId:"fixture-snapshot",
      snapshotContract:{kind:"METADATA_INVENTORY",recoverableBackup:false}}});
  });
  it.each([undefined,{stored:false,problems:[]},{stored:true,problems:[{type:"fixture"}]}])(
    "returns 503 for unusable capture: %j",async(backup)=>{
      f.run.mockResolvedValue({ran:true,backup});
      const response=await post();
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({code:"BACKUP_CAPTURE_UNAVAILABLE"});
    });
  it("returns 503 without claiming nothing was stored when retention may have failed after the write",async()=>{
    f.run.mockRejectedValue(new Error("retention fixture"));
    const response=await post();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({message:"Inventory operation did not complete; check the latest manifest."});
  });
});
