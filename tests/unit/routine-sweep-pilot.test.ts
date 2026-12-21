import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import routineSweep from "../../netlify/functions/routine-sweep.js";

const {getRuntime,runLocalTick,query}=vi.hoisted(()=>({
  getRuntime:vi.fn(),runLocalTick:vi.fn(),query:vi.fn(),
}));
vi.mock("../../src/server/http/runtime.js",()=>({getRuntime}));
vi.mock("../../src/server/routines/tick.js",()=>({runLocalTick}));

const site="00000000-0000-4000-8000-000000000011";
const db="aion_f04_pilot_case01";
const owner="synthetic-owner";
const pilotConfig={
  APP_ENV:"staging",AION_AUTH_DB_ENABLED:"1",
  SITE_ID:site,SITE_NAME:"aion-f04-pilot",AION_F04_PRIVATE_PILOT_ENABLED:"1",
  AION_F04_PILOT_SITE_ID:site,AION_F04_PILOT_DATABASE_NAME:db,
};
function configurePilot(overrides:Record<string,string|undefined>={}){
  for(const [key,value] of Object.entries({...pilotConfig,...overrides}))vi.stubEnv(key,value);
}
beforeEach(()=>{
  for(const key of Object.keys(pilotConfig))vi.stubEnv(key,undefined);
  for(const key of ["AION_ROUTINE_SWEEP_ENABLED","AION_ROUTINE_WORKER_ENABLED","AION_HISTORY_MISSIONS_ENABLED"]){
    vi.stubEnv(key,"1");
  }
  query.mockReset().mockResolvedValue({rows:[{db,pilot_site:site}]});
  getRuntime.mockReset().mockReturnValue({authPool:{query},config:{ownerGoogleSub:owner}});
  runLocalTick.mockReset();
});
afterEach(()=>vi.unstubAllEnvs());
describe("hosted pilot scheduler lane",()=>{
  it("runs only pilot fixtures if the isolated binding is valid",async()=>{
    configurePilot();
    await routineSweep();
    expect(runLocalTick).toHaveBeenCalledExactlyOnceWith({query},owner,{
      routines:true,missions:false,localConditions:true,localCoalescing:true,canStart:expect.any(Function),
    });
  });
  it("does not use the ordinary scheduler after the pilot marker is revoked",async()=>{
    configurePilot();
    await routineSweep();
    expect(runLocalTick).toHaveBeenCalledTimes(1);
    query.mockResolvedValue({rows:[{db,pilot_site:null}]});
    await routineSweep();
    expect(runLocalTick).toHaveBeenCalledTimes(1);
  });
  it("does not fall through for missing pilot credentials or a partially configured pilot",async()=>{
    configurePilot({AION_F04_PRIVATE_PILOT_ENABLED:"0",AION_F04_PILOT_SITE_ID:undefined});
    await routineSweep();
    expect(query).not.toHaveBeenCalled();
    expect(runLocalTick).not.toHaveBeenCalled();
    getRuntime.mockReturnValue({config:{ownerGoogleSub:owner}});
    await expect(routineSweep()).resolves.toBeUndefined();
    expect(runLocalTick).not.toHaveBeenCalled();
  });
  it("contains the isolated project even when the pilot variables are entirely missing",async()=>{
    vi.stubEnv("SITE_NAME","aion-f04-pilot");
    await routineSweep();
    expect(query).not.toHaveBeenCalled();
    expect(runLocalTick).not.toHaveBeenCalled();
  });
  it("preserves the ordinary scheduler on non-pilot configuration",async()=>{
    vi.stubEnv("SITE_NAME","aion-agent");
    await routineSweep();
    expect(runLocalTick).toHaveBeenCalledExactlyOnceWith({query},owner,{routines:true,missions:true,admitScheduled:true,canStart:expect.any(Function)});
  });
});
