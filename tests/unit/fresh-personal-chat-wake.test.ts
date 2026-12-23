import {beforeEach,describe,expect,it,vi} from "vitest";
import type {Runtime} from "../../src/server/http/runtime.js";
import {publishHostedQueue} from "../../src/server/queue/hosted-queue.js";

const f=vi.hoisted(()=>({publish:vi.fn(),shared:vi.fn(),core:vi.fn(),query:vi.fn()}));
vi.mock("../../src/server/queue/platform-executor.js",()=>({
  composePlatformExecutor:async()=>({outbox:{publishOne:f.publish}}),
  hostedChatEnabled:()=>true,ownerChatPilotEnabled:()=>false,paidExecutionEnabled:()=>true,
}));
vi.mock("../../src/server/queue/core-dispatch.js",async load=>({
  ...await load<typeof import("../../src/server/queue/core-dispatch.js")>(),
  sharedCoreDispatchEnabled:f.shared,dispatchCoreTurn:f.core,
}));
const env={AION_HOSTED_CHAT_RECOVERY_ENABLED:"1",AION_NATIVE_CHAT_BACKGROUND_ENABLED:"1",
  AION_NATIVE_CHAT_BACKGROUND_KEY:"a".repeat(64)};
const rt={config:{appEnv:"production",ownerGoogleSub:"fixture"},authPool:{query:f.query}} as unknown as Runtime;
beforeEach(()=>{
  vi.resetAllMocks();
  f.query.mockImplementation(async(sql:string)=>({rows:sql.includes("SELECT id FROM users")?
    [{id:"fixture-owner"}]:[{gate:"UNLOCKED",dispatch_enabled:true}]}));
  f.shared.mockReturnValue(false);
});

describe("wake publication after durable chat admission",()=>{
  it.each(["PUBLISHED","REDELIVERY_POSSIBLE"])("does not probe recovery or send twice after %s",async result=>{
    f.publish.mockResolvedValueOnce(result);
    expect(await publishHostedQueue(rt,"fixture-owner",env,true)).toBe(result);
    expect(f.query).toHaveBeenCalledTimes(1);
    expect(f.publish).toHaveBeenCalledExactlyOnceWith("fixture-owner",undefined,undefined,undefined,false);
  });
  it("recovers historical state before retrying a definite EMPTY",async()=>{
    f.publish.mockResolvedValueOnce("EMPTY").mockResolvedValueOnce("PUBLISHED");
    expect(await publishHostedQueue(rt,"fixture-owner",env,true)).toBe("PUBLISHED");
    expect(f.publish).toHaveBeenCalledTimes(2);
    expect(f.query.mock.calls.some(([sql])=>sql.includes("recoverable_task_id"))).toBe(true);
  });
  it("does not retry an unexpected error with ambiguous delivery",async()=>{
    f.publish.mockRejectedValueOnce(new Error("unknown outcome"));
    await expect(publishHostedQueue(rt,"fixture-owner",env,true)).rejects.toThrow("unknown outcome");
    expect(f.publish).toHaveBeenCalledTimes(1);
  });
  it.each([false,true])("keeps recovery first outside eligible native admission (%s)",async fresh=>{
    f.publish.mockResolvedValueOnce("EMPTY");
    await publishHostedQueue(rt,"fixture-owner",fresh?{...env,AION_NATIVE_CHAT_BACKGROUND_ENABLED:"0"}:env,fresh);
    expect(f.query.mock.calls[0]?.[0]).toContain("SELECT id FROM users");
    expect(f.publish).toHaveBeenCalledTimes(1);
  });
  it("preserves the shared dispatcher",async()=>{
    f.shared.mockReturnValue(true);
    f.core.mockResolvedValue({wake:"EMPTY",advanced:0,failed:0});
    expect(await publishHostedQueue(rt,"fixture-owner",env,true)).toBe("EMPTY");
    expect(f.core).toHaveBeenCalledTimes(1);
    expect(f.publish).not.toHaveBeenCalled();
  });
  it("refreshes the shared dispatcher once after it creates a new local step",async()=>{
    f.shared.mockReturnValue(true);
    f.core.mockResolvedValueOnce({wake:"EMPTY",advanced:1,failed:0})
      .mockResolvedValueOnce({wake:"PUBLISHED",advanced:1,failed:0});
    expect(await publishHostedQueue(rt,"fixture-owner",env,true)).toBe("PUBLISHED");
    expect(f.core).toHaveBeenCalledTimes(2);
    expect(f.publish).not.toHaveBeenCalled();
  });
});
