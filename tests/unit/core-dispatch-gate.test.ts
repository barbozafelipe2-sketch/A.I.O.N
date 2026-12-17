import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {dispatchCoreTurn,sharedCoreDispatchEnabled} from "../../src/server/queue/core-dispatch.js";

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

describe("shared dispatch receipt handling",()=>{
  const pool={query:async()=>({rows:[{id:"stale",lane:"MISSION_TOOL"},{id:"ready",lane:"MISSION_TOOL"},{id:"chat",lane:"CHAT"}]})} as unknown as AuthPool;
  it.each(["EMPTY","DEFERRED","DISABLED"] as const)("keeps a real publication when chat returns %s",async status=>{
    const attempts:string[]=[];
    const result=await dispatchCoreTurn({pool,env:on,ownerSub:"fixture",publishChat:async()=>status,
      publishMissionTool:async id=>{attempts.push(id);return id==="stale"?"EMPTY" as const:"PUBLISHED" as const;}});
    expect(attempts).toEqual(["stale","ready"]);
    expect(result).toMatchObject({wake:"PUBLISHED",advanced:1,failed:0});
  });
  it("does not retry an ambiguous tool wake and keeps its outcome across lanes",async()=>{
    const attempts:string[]=[];
    const result=await dispatchCoreTurn({pool,env:on,ownerSub:"fixture",publishChat:async()=>"PUBLISHED" as const,
      publishMissionTool:async id=>{attempts.push(id);return "REDELIVERY_POSSIBLE" as const;}});
    expect(attempts).toEqual(["stale"]);
    expect(result.wake).toBe("REDELIVERY_POSSIBLE");
  });
});

it("does not publish a second chat after losing the first confirmation",async()=>{
  const pool={query:async()=>({rows:[{id:"one",lane:"CHAT"},{id:"two",lane:"CHAT"}]})} as unknown as AuthPool;
  const attempts:string[]=[];
  const result=await dispatchCoreTurn({pool,env:on,ownerSub:"fixture",publishChat:async id=>{
    attempts.push(id);throw Error("NO_RECEIPT");
  }});
  expect(attempts).toEqual(["one"]);
  expect(result.failed).toBe(1);
});
