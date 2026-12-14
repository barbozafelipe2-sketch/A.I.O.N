import {describe,expect,it,vi} from "vitest";
import {privateRoutinePilotReady} from "../../src/server/routines/private-pilot.js";
const site="00000000-0000-4000-8000-000000000011";
const db="aion_f04_pilot_case01";
const env={APP_ENV:'staging',AION_AUTH_DB_ENABLED:'1',SITE_ID:site,SITE_NAME:"aion-f04-isolated-test",AION_F04_PILOT_SITE_ID:site,
  AION_F04_PILOT_DATABASE_NAME:db,AION_F04_PRIVATE_PILOT_ENABLED:"1",
  AION_ROUTINE_SWEEP_ENABLED:"1",AION_ROUTINE_WORKER_ENABLED:"1"};
describe("private routine pilot binding",()=>{
  it("does not query the database when defaults, site binding, worker or owner are missing",async()=>{
    const query=vi.fn();
    for(const patch of [{APP_ENV:'production'},{APP_ENV:undefined},{AION_AUTH_DB_ENABLED:'0'},{AION_F04_PRIVATE_PILOT_ENABLED:undefined},{SITE_ID:undefined},
      {AION_F04_PILOT_SITE_ID:undefined},{AION_ROUTINE_WORKER_ENABLED:"0"},{SITE_NAME:undefined}]){
      expect(await privateRoutinePilotReady({query},"fixture-owner",{...env,...patch})).toBe(false);
    }
    expect(await privateRoutinePilotReady({query},"",{...env})).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });
  it("cannot be enabled on the existing production site even with matching supplied identifier",async()=>{
    const query=vi.fn();
    const production="476bef64-ade5-4da5-869f-9dfc4089f155";
    expect(await privateRoutinePilotReady({query},"fixture-owner",{...env,SITE_ID:production,AION_F04_PILOT_SITE_ID:production})).toBe(false);
    expect(await privateRoutinePilotReady({query},"fixture-owner",{...env,SITE_NAME:"aion-agent"})).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });
  it("requires the actual database name and independent database-side marker",async()=>{
    const query=vi.fn().mockResolvedValue({rows:[{db,pilot_site:site}]});
    expect(await privateRoutinePilotReady({query},"fixture-owner",env)).toBe(true);
    query.mockResolvedValue({rows:[]});
    expect(await privateRoutinePilotReady({query},"fixture-owner",env)).toBe(false);
    query.mockResolvedValue({rows:[{db,pilot_site:null}]});
    expect(await privateRoutinePilotReady({query},"fixture-owner",env)).toBe(false);
    query.mockResolvedValue({rows:[{db:"default_db",pilot_site:site}]});
    expect(await privateRoutinePilotReady({query},"fixture-owner",env)).toBe(false);
    query.mockRejectedValue(Error("DISCONNECTED"));
    expect(await privateRoutinePilotReady({query},"fixture-owner",env)).toBe(false);
  });
});
