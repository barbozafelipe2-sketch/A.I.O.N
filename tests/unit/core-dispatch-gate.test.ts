import {describe,expect,it} from "vitest";
import {sharedCoreDispatchEnabled} from "../../src/server/queue/core-dispatch.js";

const on={AION_SHARED_CORE_DISPATCH_ENABLED:"1"};

describe("shared core dispatch rollout gate",()=>{
  it("opens only for production with the explicit flag",()=>{
    expect(sharedCoreDispatchEnabled("production",on)).toBe(true);
    expect(sharedCoreDispatchEnabled("production",{...on,SITE_NAME:"aion-agent"})).toBe(true);
    expect(sharedCoreDispatchEnabled("staging",on)).toBe(false);
    expect(sharedCoreDispatchEnabled("production",{})).toBe(false);
    expect(sharedCoreDispatchEnabled("production",{AION_SHARED_CORE_DISPATCH_ENABLED:"0"})).toBe(false);
  });
  it("never opens on the isolated pilot, even under the production name",()=>{
    expect(sharedCoreDispatchEnabled("production",{...on,SITE_NAME:"aion-f04-pilot"})).toBe(false);
    expect(sharedCoreDispatchEnabled("production",{...on,AION_F04_PRIVATE_PILOT_ENABLED:"1"})).toBe(false);
    expect(sharedCoreDispatchEnabled("production",{...on,AION_F04_PILOT_SITE_ID:"site"})).toBe(false);
    expect(sharedCoreDispatchEnabled("production",{...on,AION_F04_PILOT_DATABASE_NAME:"db"})).toBe(false);
  });
});
