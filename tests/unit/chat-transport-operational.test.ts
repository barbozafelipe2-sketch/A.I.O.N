import {describe,expect,it} from "vitest";
import {chatTransportOperational,ownerPilotTransportOperational} from "../../src/server/queue/platform-executor-config.js";

describe("independent readiness of the primary chat worker",()=>{
  const native={AION_NATIVE_CHAT_BACKGROUND_ENABLED:"1",AION_NATIVE_CHAT_BACKGROUND_KEY:"a".repeat(64),
    AION_ROUTINE_SWEEP_ENABLED:"1",AION_HOSTED_CHAT_RECOVERY_ENABLED:"1"};
  const awl={AION_AWL_HOMOLOGATED:"1",AION_AWL_DEPENDENCIES_REVIEWED:"1"};
  it("uses Netlify background recovery instead of retired AWL sign-offs",()=>{
    expect(chatTransportOperational(native)).toBe(true);
    expect(ownerPilotTransportOperational(native)).toBe(true);
    expect(chatTransportOperational({...native,AION_NATIVE_CHAT_BACKGROUND_ENABLED:undefined})).toBe(true);
    expect(chatTransportOperational({...native,["AWL_"+"API_KEY"]:"test-queue",AION_NATIVE_CHAT_BACKGROUND_ENABLED:undefined})).toBe(true);
  });
  it("does not pretend an explicitly selected but incomplete native transport works",()=>{
    for(const changed of [{AION_NATIVE_CHAT_BACKGROUND_KEY:undefined},{AION_HOSTED_CHAT_RECOVERY_ENABLED:"0"}]){
      expect(chatTransportOperational({...awl,...native,...changed})).toBe(false);
      expect(ownerPilotTransportOperational({...awl,...native,...changed})).toBe(false);
    }
  });
  it("runs native chat recovery even with the unrelated routines disabled",()=>{
    expect(chatTransportOperational({...native,AION_ROUTINE_SWEEP_ENABLED:"0"})).toBe(true);
  });
  it("preserves dependencies for legacy and rejects invalid transport selection",()=>{
    expect(chatTransportOperational({...awl,...native,AION_NATIVE_CHAT_BACKGROUND_ENABLED:"0"})).toBe(true);
    expect(chatTransportOperational({...native,AION_NATIVE_CHAT_BACKGROUND_ENABLED:"0"})).toBe(false);
    expect(ownerPilotTransportOperational({AION_AWL_DEPENDENCIES_REVIEWED:"1"})).toBe(true);
    expect(ownerPilotTransportOperational({...awl,AION_NATIVE_CHAT_BACKGROUND_ENABLED:"garbage"})).toBe(false);
  });
});
