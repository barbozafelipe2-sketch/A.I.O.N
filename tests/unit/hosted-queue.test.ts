import {describe,expect,it} from "vitest";
import {platformExecutorEnabled} from "../../src/server/queue/platform-executor.js";
import {handleHostedEvent} from "../../src/server/queue/hosted-queue.js";
describe("Hosted executor activation gates",()=>{
  it("rejects events before database or provider access while disabled",async()=>{
    expect(platformExecutorEnabled({})).toBe(false);
    expect(await handleHostedEvent("aion.chat.wake.v1",{ownerId:"untrusted"},{})).toBe("DISABLED");
  });
  it("requires every explicit gate and a production environment",async()=>{
    const env={APP_ENV:"production",AION_EXECUTOR_ENABLED:"1",AION_GATEWAY_HOMOLOGATED:"1",AION_JOURNAL_HOMOLOGATED:"1",AION_AWL_HOMOLOGATED:"1",AION_AWL_DEPENDENCIES_REVIEWED:"1"};
    expect(platformExecutorEnabled(env)).toBe(true);
    expect(platformExecutorEnabled({...env,APP_ENV:"staging"})).toBe(false);
    expect(platformExecutorEnabled({...env,AION_AWL_DEPENDENCIES_REVIEWED:"0"})).toBe(false);
    expect(await handleHostedEvent("aion.chat.wake.v1",{ownerId:"untrusted"},env)).toBe("INVALID_EVENT");
    expect(await handleHostedEvent("unknown",{},env)).toBe("INVALID_EVENT");
  });
});
