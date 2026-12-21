import {afterEach,describe,expect,it,vi} from "vitest";
import routineSweep from "../../netlify/functions/routine-sweep.js";

const f=vi.hoisted(()=>({
  runtime:{authPool:{},config:{ownerGoogleSub:"fixture-owner",appEnv:"production"}},
  recover:vi.fn(async()=>"EMPTY"),core:vi.fn(async()=>({advanced:0,failed:0,wake:"EMPTY"})),local:vi.fn(),production:vi.fn(),legacyExport:vi.fn(),
}));
vi.mock("../../src/server/http/runtime.js",()=>({getRuntime:()=>f.runtime}));
vi.mock("../../src/server/routines/tick.js",()=>({runLocalTick:f.local}));
vi.mock("../../src/server/queue/hosted-queue.js",()=>({recoverHostedChat:f.recover,runHostedCoreTurn:f.core}));

vi.mock("../../src/server/artifacts/production-queue.js",()=>({consumeProduction:f.production}));
vi.mock("../../src/server/artifacts/chat-export.js",()=>({consumeChatExport:f.legacyExport}));

afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();});
describe("native chat can recover without activating other scheduled work",()=>{
  function flags(){
    vi.stubEnv("APP_ENV","production");
    vi.stubEnv("SITE_NAME","fixture-site");
    for(const key of ["AION_F04_PRIVATE_PILOT_ENABLED","AION_F04_PILOT_SITE_ID",
      "AION_F04_PILOT_DATABASE_NAME","AION_F07_ARTIFACTS_ENABLED",
      "AION_F07_PRODUCTION_QUEUE_ENABLED"])vi.stubEnv(key,undefined);
    vi.stubEnv("AION_ROUTINE_SWEEP_ENABLED","0");
    vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_ENABLED","1");
    vi.stubEnv("AION_HOSTED_CHAT_RECOVERY_ENABLED","1");
    vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_KEY","b".repeat(64));
    vi.stubEnv("AION_ROUTINE_WORKER_ENABLED","1");
    vi.stubEnv("AION_BACKUP_SNAPSHOT_ENABLED","1");
    // Isolate this test's intended lanes from independent default-on production features.
    for(const key of ["AION_BACKUP_ENABLED","AION_DAILY_BRIEFING_ENABLED","AION_MEMORY_CONSOLIDATION_ENABLED",
      "AION_PRIVATE_STORAGE_ENABLED","AION_F07_CHAT_EXPORT_ENABLED"])vi.stubEnv(key,"0");
  }
  it("recovers chat and native PDFs without enabling general automation",async()=>{
    flags();
    await routineSweep();
    expect(f.recover).toHaveBeenCalledExactlyOnceWith(f.runtime,process.env,true,true);
    expect(f.production).toHaveBeenCalledOnce();
    expect(f.legacyExport).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
    expect(f.core).not.toHaveBeenCalled();
  });
  it("recovers shared missions and admits approved routines with the production native queue without general maintenance",async()=>{
    flags();
    vi.stubEnv("APP_ENV","production");
    vi.stubEnv("AION_ROUTINE_SWEEP_ENABLED",undefined);
    vi.stubEnv("AION_SHARED_CORE_DISPATCH_ENABLED",undefined);
    vi.stubEnv("AION_COGNITIVE_MISSIONS_ENABLED","1");
    await routineSweep();
    expect(f.recover).toHaveBeenCalledExactlyOnceWith(f.runtime,process.env,false,false);
    expect(f.local).toHaveBeenCalledExactlyOnceWith(f.runtime.authPool,"fixture-owner",{routines:false,missions:false,admitScheduled:true,canStart:expect.any(Function)});
    expect(f.core).toHaveBeenCalledExactlyOnceWith(f.runtime);
    expect(f.legacyExport).not.toHaveBeenCalled();
  });
  it("does not recover chat without native transport readiness",async()=>{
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
  function productionFlags(){
    flags();
    vi.stubEnv("AION_F07_ARTIFACTS_ENABLED","1");
    vi.stubEnv("AION_F07_PRODUCTION_QUEUE_ENABLED","1");
    vi.stubEnv("AION_F07_CHAT_EXPORT_ENABLED","0");
  }
  it("advances only opted-in document production when native chat and the full sweep are off",async()=>{
    productionFlags();
    vi.stubEnv("AION_HOSTED_CHAT_RECOVERY_ENABLED","0");
    await routineSweep();
    expect(f.production).toHaveBeenCalledExactlyOnceWith(f.runtime.authPool,"fixture-owner");
    expect(f.recover).not.toHaveBeenCalled();
    expect(f.local).not.toHaveBeenCalled();
    expect(f.legacyExport).not.toHaveBeenCalled();
  });
  it("runs both limited lanes despite failure of one",async()=>{
    productionFlags();
    f.production.mockRejectedValueOnce(Error("fixture"));
    await expect(routineSweep()).rejects.toThrow("AION_MAINTENANCE_PARTIAL:ARTIFACT_PRODUCTION");
    expect(f.recover).toHaveBeenCalledTimes(1);
    expect(f.production).toHaveBeenCalledTimes(1);
    expect(f.local).not.toHaveBeenCalled();
  });
  it.each(["AION_F07_ARTIFACTS_ENABLED","AION_F07_PRODUCTION_QUEUE_ENABLED","AION_F04_PILOT_DATABASE_NAME"])(
    "does not advance document production with %s denied or isolated",async key=>{
      productionFlags();
      vi.stubEnv(key,key.startsWith("AION_F04")?"pilot-fixture":"0");
      await routineSweep();
      expect(f.production).not.toHaveBeenCalled();
      expect(f.legacyExport).not.toHaveBeenCalled();
    });
});
