import {describe,expect,it} from "vitest";
import {platformExecutorEnabled,paidExecutionEnabled} from "../../src/server/queue/platform-executor.js";
import {handleHostedEvent} from "../../src/server/queue/hosted-queue.js";
describe("Hosted executor activation gates",()=>{
  it("rejects events before database or provider access while disabled",async()=>{
    expect(platformExecutorEnabled({})).toBe(false);
    expect(await handleHostedEvent("aion.chat.wake.v1",{ownerId:"untrusted"},{})).toBe("DISABLED");
  });
  it("defaults to admission for the configured production executor and preserves explicit pauses",async()=>{
    const env={APP_ENV:"production",AION_EXECUTOR_ENABLED:"1",AION_GATEWAY_HOMOLOGATED:"1",AION_JOURNAL_HOMOLOGATED:"1",AION_AWL_HOMOLOGATED:"1",AION_AWL_DEPENDENCIES_REVIEWED:"1"};
    expect(platformExecutorEnabled(env)).toBe(true);
    expect(paidExecutionEnabled(env)).toBe(true);
    const paid={...env,AION_PAID_DISPATCH_HOMOLOGATED:"1",AION_CHAT_ADMISSION_ENABLED:"1"};
    expect(paidExecutionEnabled(paid)).toBe(true);
    expect(paidExecutionEnabled({...paid,AION_PAID_DISPATCH_HOMOLOGATED:"0"})).toBe(false);
    expect(paidExecutionEnabled({...paid,AION_CHAT_ADMISSION_ENABLED:"0"})).toBe(false);
    expect(platformExecutorEnabled({...env,APP_ENV:"staging"})).toBe(false);
    expect(platformExecutorEnabled({...env,AION_AWL_DEPENDENCIES_REVIEWED:"0"})).toBe(false);
    expect(await handleHostedEvent("aion.chat.wake.v1",{ownerId:"untrusted"},env)).toBe("INVALID_EVENT");
    expect(await handleHostedEvent("unknown",{},env)).toBe("INVALID_EVENT");
  });
});
