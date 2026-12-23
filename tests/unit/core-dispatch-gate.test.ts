import {describe,expect,it,vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {dispatchCoreTurn,dispatchCoreWakeWithFollowUp,sharedCoreDispatchEnabled} from "../../src/server/queue/core-dispatch.js";
import {missionSweepEnabled} from "../../src/server/queue/shared-queue-config.js";

const on={AION_SHARED_CORE_DISPATCH_ENABLED:"1"};

describe("shared core dispatch rollout gate",()=>{
  it("preserves explicit production rollout and rejects an unconfigured default",()=>{
    expect(sharedCoreDispatchEnabled("production",on)).toBe(true);
    expect(sharedCoreDispatchEnabled("production",{...on,SITE_NAME:"aion-agent"})).toBe(true);
    expect(sharedCoreDispatchEnabled("staging",on)).toBe(false);
    expect(sharedCoreDispatchEnabled("production",{})).toBe(false);
    expect(sharedCoreDispatchEnabled("production",{AION_SHARED_CORE_DISPATCH_ENABLED:"0"})).toBe(false);
  });
  it("defaults the configured native mission queue without enabling the full sweep",()=>{
    const env={APP_ENV:"production",AION_COGNITIVE_MISSIONS_ENABLED:"1",
      AION_NATIVE_CHAT_BACKGROUND_ENABLED:"1",AION_NATIVE_CHAT_BACKGROUND_KEY:"a".repeat(64),
      AION_HOSTED_CHAT_RECOVERY_ENABLED:"1"};
    expect(sharedCoreDispatchEnabled("production",env)).toBe(true);
    expect(missionSweepEnabled("production",env)).toBe(true);
    for(const override of [
      {AION_ROUTINE_SWEEP_ENABLED:"0"},{AION_ROUTINE_SWEEP_ENABLED:"invalid"},
      {AION_NATIVE_CHAT_BACKGROUND_KEY:""},{AION_HOSTED_CHAT_RECOVERY_ENABLED:"0"},
      {SITE_NAME:"aion-f04-pilot"},
    ]){
      expect(sharedCoreDispatchEnabled("production",{...env,...override})).toBe(false);
      expect(missionSweepEnabled("production",{...env,...override})).toBe(false);
    }
    for(const override of [{AION_SHARED_CORE_DISPATCH_ENABLED:"0"},{AION_SHARED_CORE_DISPATCH_ENABLED:"invalid"},{AION_COGNITIVE_MISSIONS_ENABLED:"0"}]){
      expect(sharedCoreDispatchEnabled("production",{...env,...override})).toBe(false);
      expect(missionSweepEnabled("production",{...env,...override})).toBe(true); // Independent approved zero-cost lanes remain schedulable.
    }
    expect(sharedCoreDispatchEnabled("staging",env)).toBe(false);
    expect(missionSweepEnabled("staging",env)).toBe(false);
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

describe("bounded follow-up after a local core advance",()=>{
  it("refreshes the queue once for a newly created child instead of waiting for the sweep",async()=>{
    const run=vi.fn<()=>Promise<{advanced:number;failed:number;wake:"EMPTY"|"PUBLISHED"}>>()
      .mockResolvedValueOnce({advanced:1,failed:0,wake:"EMPTY"})
      .mockResolvedValueOnce({advanced:1,failed:0,wake:"PUBLISHED"});
    expect(await dispatchCoreWakeWithFollowUp(run)).toBe("PUBLISHED");
    expect(run).toHaveBeenCalledTimes(2);
  });
  it.each([
    {advanced:0,failed:0,wake:"EMPTY"},
    {advanced:1,failed:1,wake:"EMPTY"},
    {advanced:1,failed:0,wake:"PUBLISHED"},
    {advanced:1,failed:0,wake:"REDELIVERY_POSSIBLE"},
    {advanced:1,failed:0,wake:"DEFERRED"},
    {advanced:1,failed:0,wake:"DISABLED"},
  ] as const)("does not repeat an ambiguous, failed, idle or already sent wake: %o",async(first)=>{
    const run=vi.fn(async()=>first);
    expect(await dispatchCoreWakeWithFollowUp(run)).toBe(first.wake);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
