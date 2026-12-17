import {afterEach,describe,expect,it,vi} from "vitest";
import routineSweep from "../../netlify/functions/routine-sweep.js";

const f=vi.hoisted(()=>({
  runtime:{authPool:{},config:{ownerGoogleSub:"fixture-owner",appEnv:"production"}},
  recover:vi.fn(async()=>"EMPTY"),local:vi.fn(),
}));
vi.mock("../../src/server/http/runtime.js",()=>({getRuntime:()=>f.runtime}));
vi.mock("../../src/server/routines/tick.js",()=>({runLocalTick:f.local}));
vi.mock("../../src/server/queue/hosted-queue.js",()=>({recoverHostedChat:f.recover}));

afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();});
describe("native chat can recover without activating other scheduled work",()=>{
  function flags(){
    vi.stubEnv("SITE_NAME","fixture-site");
    vi.stubEnv("AION_ROUTINE_SWEEP_ENABLED","0");
    vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_ENABLED","1");
    vi.stubEnv("AION_HOSTED_CHAT_RECOVERY_ENABLED","1");
    vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_KEY","b".repeat(64));
    vi.stubEnv("AION_ROUTINE_WORKER_ENABLED","1");
    vi.stubEnv("AION_BACKUP_SNAPSHOT_ENABLED","1");
  }
  it("invokes only the account-chat sweep, even with other feature flags present",async()=>{
    flags();
    await routineSweep();
    expect(f.recover).toHaveBeenCalledExactlyOnceWith(f.runtime,process.env,true,true);
    expect(f.local).not.toHaveBeenCalled();
  });
  it("does not run without native transport readiness",async()=>{
    flags();
    vi.stubEnv("AION_HOSTED_CHAT_RECOVERY_ENABLED","0");
    await routineSweep();
    expect(f.recover).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
  });
  it("never uses the unisolated sweep at the F04 pilot site",async()=>{
    flags();
    vi.stubEnv("SITE_NAME","aion-f04-pilot");
    await routineSweep();
    expect(f.recover).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
  });
});
