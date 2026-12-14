import {describe,expect,it} from "vitest";
import {hostedChatEnabled,ownerChatPilotEnabled,paidExecutionEnabled,platformExecutorEnabled} from "../../src/server/queue/platform-executor.js";
import {handleHostedEvent} from "../../src/server/queue/hosted-queue.js";
describe("owner chat pilot",()=>{
  const env={APP_ENV:"production",AION_OWNER_CHAT_PILOT_ENABLED:"1",AION_AWL_DEPENDENCIES_REVIEWED:"1"};
  it("opens only the explicit production chat lane without claiming full activation",()=>{
    expect(ownerChatPilotEnabled(env)).toBe(true);
    expect(hostedChatEnabled(env)).toBe(true);
    expect(paidExecutionEnabled(env)).toBe(false);
    expect(platformExecutorEnabled(env)).toBe(false);
    expect(hostedChatEnabled({...env,APP_ENV:"staging"})).toBe(false);
    expect(hostedChatEnabled({...env,AION_AWL_DEPENDENCIES_REVIEWED:"0"})).toBe(false);
  });
  it("rejects malformed chat wakes without accepting an event-supplied owner",async()=>{
    expect(await handleHostedEvent("aion.chat.wake.v1",{ownerId:"untrusted"},env)).toBe("INVALID_EVENT");
    expect(await handleHostedEvent("aion.mission.tool.v1",{},env)).toBe("DISABLED");
  });
});
