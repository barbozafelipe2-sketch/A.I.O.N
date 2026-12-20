import {describe,expect,it} from "vitest";
import {paidChatConfigurationIssue} from "../../src/server/queue/platform-executor-config.js";

const ready={
  APP_ENV:"production",
  AION_EXECUTOR_ENABLED:"1",
  AION_GATEWAY_HOMOLOGATED:"1",
  AION_JOURNAL_HOMOLOGATED:"1",
  AION_NATIVE_CHAT_BACKGROUND_ENABLED:"1",
  AION_NATIVE_CHAT_BACKGROUND_KEY:"ab".repeat(32),
  AION_HOSTED_CHAT_RECOVERY_ENABLED:"1",
  AION_PAID_DISPATCH_HOMOLOGATED:"1",
  AION_CHAT_ADMISSION_ENABLED:"1",
};

describe("paid chat configuration",()=>{
  it("recognizes the native lane without requiring legacy attestations",()=>{
    expect(paidChatConfigurationIssue(ready)).toBeNull();
  });
  it("does not require duplicate admission flags on the configured production lane",()=>{
    const env:Record<string,string|undefined>={...ready};
    delete env.AION_CHAT_ADMISSION_ENABLED;
    delete env.AION_PAID_DISPATCH_HOMOLOGATED;
    expect(paidChatConfigurationIssue(env)).toBeNull();
    expect(paidChatConfigurationIssue({...env,AION_CHAT_ADMISSION_ENABLED:"0"})).toBe("CHAT_ADMISSION_DISABLED");
  });
  it.each([
    ["APP_ENV","ENVIRONMENT"],
    ["AION_EXECUTOR_ENABLED","EXECUTOR_DISABLED"],
    ["AION_GATEWAY_HOMOLOGATED","GATEWAY_NOT_HOMOLOGATED"],
    ["AION_JOURNAL_HOMOLOGATED","JOURNAL_NOT_HOMOLOGATED"],
    ["AION_HOSTED_CHAT_RECOVERY_ENABLED","CHAT_TRANSPORT_NOT_READY"],
    ["AION_NATIVE_CHAT_BACKGROUND_KEY","CHAT_TRANSPORT_NOT_READY"],
    ["AION_PAID_DISPATCH_HOMOLOGATED","PAID_DISPATCH_NOT_HOMOLOGATED"],
    ["AION_CHAT_ADMISSION_ENABLED","CHAT_ADMISSION_DISABLED"],
  ])("reports a fixed reason when %s is invalid",(name,reason)=>{
    expect(paidChatConfigurationIssue({...ready,[name]:"private-fixture-value"})).toBe(reason);
  });
});
