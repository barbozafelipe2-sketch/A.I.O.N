import {expect,it,vi} from "vitest";
import {accountChatTransportVersion,acceptsLegacyChatWake,hostedChatWakeRouting} from "../../src/server/queue/chat-wake-routing.js";
import {accountChatNativeConfigIssue} from "../../src/server/queue/platform-executor-config.js";
import type {AuthPool} from "../../src/server/auth/identity.js";
import type {Wake} from "../../src/server/queue/outbox.js";

const wake:Wake={schemaVersion:1,eventId:"event-1",taskId:"task-1",expectedVersion:2,environment:"production"};
const queryPool=(query:ReturnType<typeof vi.fn>)=>({query}) as unknown as Pick<AuthPool,"query">;

it("uses the native sender for every personal turn, including a pending old receipt",async()=>{
  const native=vi.fn().mockResolvedValueOnce({accepted:true}).mockResolvedValueOnce({accepted:false});
  const legacy=vi.fn(),probe=vi.fn();
  const query=vi.fn().mockResolvedValueOnce({rows:[{account_chat:true,transport:accountChatTransportVersion}]})
    .mockResolvedValue({rows:[{account_chat:true,transport:null}]});
  const selected=hostedChatWakeRouting(queryPool(query),"owner",native,{send:legacy,probe});
  await expect(selected.send(wake)).resolves.toEqual({accepted:true});
  await expect(selected.send(wake)).resolves.toEqual({accepted:false});
  await selected.probe?.(wake);
  expect(native.mock.calls).toEqual([[wake],[wake]]);
  expect(legacy).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
  expect(query).toHaveBeenCalledWith(expect.stringContaining("t.version=$3"),["owner","task-1",2]);
});

it("keeps the scoped AWL sender and probes without treating them as a personal fallback",async()=>{
  const native=vi.fn(),send=vi.fn().mockResolvedValue({accepted:true}),probe=vi.fn();
  const query=vi.fn().mockResolvedValue({rows:[{account_chat:false,transport:null}]});
  const selected=hostedChatWakeRouting(queryPool(query),"owner",native,{send,probe});
  await expect(selected.send(wake)).resolves.toEqual({accepted:true});
  await selected.probe?.(wake);
  expect(send).toHaveBeenCalledOnce();expect(probe).toHaveBeenCalledOnce();expect(native).not.toHaveBeenCalled();
});

it("permits incoming legacy delivery only for an exact old account receipt or scoped task",async()=>{
  const query=vi.fn()
    .mockResolvedValueOnce({rows:[{account_chat:true,transport:null}]})
    .mockResolvedValueOnce({rows:[{account_chat:true,transport:accountChatTransportVersion}]})
    .mockResolvedValueOnce({rows:[{account_chat:false,transport:null}]})
    .mockResolvedValueOnce({rows:[]});
  const pool=queryPool(query);
  await expect(acceptsLegacyChatWake(pool,"owner",wake)).resolves.toBe(true);
  await expect(acceptsLegacyChatWake(pool,"owner",wake)).resolves.toBe(false);
  await expect(acceptsLegacyChatWake(pool,"owner",wake)).resolves.toBe(true);
  await expect(acceptsLegacyChatWake(pool,"owner",wake)).resolves.toBe(false);
});

it("does not treat AWL or an incomplete key as native readiness for new personal turns",()=>{
  const wl={AION_AWL_HOMOLOGATED:"1",AION_AWL_DEPENDENCIES_REVIEWED:"1"};
  const ready={...wl,AION_NATIVE_CHAT_BACKGROUND_KEY:"a".repeat(64),AION_HOSTED_CHAT_RECOVERY_ENABLED:"1"};
  expect(accountChatNativeConfigIssue(wl)).toBe("NATIVE_CHAT_RECOVERY");
  expect(accountChatNativeConfigIssue({...ready,AION_NATIVE_CHAT_BACKGROUND_ENABLED:"0"})).toBe("NATIVE_CHAT_RECOVERY");
  expect(accountChatNativeConfigIssue({...ready,AION_NATIVE_CHAT_BACKGROUND_ENABLED:"broken"})).toBe("CHAT_TRANSPORT_CONFIG");
  expect(accountChatNativeConfigIssue(ready)).toBeNull();
});
