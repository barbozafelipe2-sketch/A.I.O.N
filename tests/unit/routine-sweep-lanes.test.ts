import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import routineSweep from "../../netlify/functions/routine-sweep.js";

const {getRuntime,runLocalTick,deliverDailyBriefing,query,runHostedCoreTurn}=vi.hoisted(()=>({
  getRuntime:vi.fn(),runLocalTick:vi.fn(),deliverDailyBriefing:vi.fn(),query:vi.fn(),runHostedCoreTurn:vi.fn(),
}));
vi.mock("../../src/server/http/runtime.js",()=>({getRuntime}));
vi.mock("../../src/server/routines/tick.js",()=>({runLocalTick}));
vi.mock("../../src/server/operations/daily-briefing-delivery.js",async load=>({
  ...(await load<typeof import("../../src/server/operations/daily-briefing-delivery.js")>()),deliverDailyBriefing}));
vi.mock("../../src/server/queue/hosted-queue.js",()=>({runHostedCoreTurn}));
vi.mock("../../src/server/missions/chat-audit-executor.js",()=>({advanceChatAuditObjective:vi.fn()}));

const owner="synthetic-owner";
const envKeys=["AION_ROUTINE_SWEEP_ENABLED","AION_ROUTINE_WORKER_ENABLED","AION_HISTORY_MISSIONS_ENABLED",
  "AION_DAILY_BRIEFING_ENABLED","AION_SHARED_CORE_DISPATCH_ENABLED","SITE_NAME",
  "AION_F04_PRIVATE_PILOT_ENABLED","AION_F04_PILOT_SITE_ID","AION_F04_PILOT_DATABASE_NAME"];
function runtime(appEnv:string){
  return {authPool:{query},config:{ownerGoogleSub:owner,appEnv}};
}
beforeEach(()=>{
  for(const key of envKeys)vi.stubEnv(key,undefined);
  vi.stubEnv("APP_ENV","staging");
  vi.stubEnv("AION_ROUTINE_SWEEP_ENABLED","1");
  vi.stubEnv("SITE_NAME","aion-agent");
  query.mockReset().mockResolvedValue({rows:[]});
  getRuntime.mockReset().mockReturnValue(runtime("staging"));
  runLocalTick.mockReset().mockResolvedValue({checked:0,queued:0,failed:0});
  deliverDailyBriefing.mockReset().mockResolvedValue(undefined);
  runHostedCoreTurn.mockReset().mockResolvedValue({advanced:0,failed:0,wake:"EMPTY"});
});
afterEach(()=>vi.unstubAllEnvs());
describe("hosted sweep lane composition",()=>{
  it("runs the routines and briefing lanes in the same invocation",async()=>{
    vi.stubEnv("AION_ROUTINE_WORKER_ENABLED","1");
    vi.stubEnv("AION_HISTORY_MISSIONS_ENABLED","1");
    vi.stubEnv("AION_DAILY_BRIEFING_ENABLED","1");
    await routineSweep();
    expect(runLocalTick).toHaveBeenCalledExactlyOnceWith({query},owner,{routines:true,missions:true,admitScheduled:true,canStart:expect.any(Function)});
    expect(deliverDailyBriefing).toHaveBeenCalledExactlyOnceWith({query},owner,expect.any(Number));
  });
  it("keeps the routines lane running when the briefing lane fails, then reports the partial sweep",async()=>{
    vi.stubEnv("AION_ROUTINE_WORKER_ENABLED","1");
    vi.stubEnv("AION_DAILY_BRIEFING_ENABLED","1");
    deliverDailyBriefing.mockRejectedValue(Error("briefing down"));
    await expect(routineSweep()).rejects.toThrow("AION_MAINTENANCE_PARTIAL:BRIEFING");
    expect(runLocalTick).toHaveBeenCalledTimes(1);
  });
  it("turns the local workers off and dispatches through the shared core in production",async()=>{
    getRuntime.mockReturnValue(runtime("production"));
    vi.stubEnv("APP_ENV","production");
    for(const key of ["AION_DAILY_BRIEFING_ENABLED","AION_F07_ARTIFACTS_ENABLED","AION_MEMORY_CONSOLIDATION_ENABLED","AION_BACKUP_ENABLED"])
      vi.stubEnv(key,"0");
    vi.stubEnv("AION_SHARED_CORE_DISPATCH_ENABLED","1");
    vi.stubEnv("AION_ROUTINE_WORKER_ENABLED","1");
    vi.stubEnv("AION_HISTORY_MISSIONS_ENABLED","1");
    await routineSweep();
    expect(runLocalTick).toHaveBeenCalledExactlyOnceWith({query},owner,{routines:false,missions:false,admitScheduled:true,canStart:expect.any(Function)});
    expect(runHostedCoreTurn).toHaveBeenCalledExactlyOnceWith(runtime("production"));
  });
  it("exits before opening the runtime while the sweep flag is off",async()=>{
    vi.stubEnv("AION_ROUTINE_SWEEP_ENABLED",undefined);
    await routineSweep();
    expect(getRuntime).not.toHaveBeenCalled();
    expect(runLocalTick).not.toHaveBeenCalled();
  });
  it("fails loudly on the ordinary path when storage is unavailable",async()=>{
    getRuntime.mockReturnValue({config:{ownerGoogleSub:owner,appEnv:"staging"}});
    await expect(routineSweep()).rejects.toThrow("ROUTINE_STORAGE_UNAVAILABLE");
    expect(runLocalTick).not.toHaveBeenCalled();
  });
});
