import {describe,expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {makeNetlifyWakeSender,makeSdkWakeSender} from "../../src/server/queue/netlify-transport.js";
describe("Async Workloads REST claim check",()=>{
  it("is disabled by default and emits only an event envelope",async()=>{
    const fetcher=vi.fn<typeof fetch>().mockResolvedValue(new Response(null,{status:202}));
    const wake={schemaVersion:1 as const,eventId:randomUUID(),taskId:randomUUID(),expectedVersion:1,environment:"test" as const};
    const cfg={origin:"https://example.test",apiKey:"fixture",enabled:false};
    expect(await makeNetlifyWakeSender(cfg,fetcher)(wake)).toEqual({accepted:false});
    expect(fetcher).not.toHaveBeenCalled();
    expect(await makeNetlifyWakeSender({...cfg,enabled:true},fetcher)(wake)).toEqual({accepted:true});
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({eventName:"aion.chat.wake.v1",data:wake});
  });
});

describe("official workload SDK acknowledgement",()=>{
  it("does not confuse a rejected event with transport success",async()=>{
    const wake={schemaVersion:1 as const,eventId:randomUUID(),taskId:randomUUID(),expectedVersion:1,environment:"test" as const};
    const send=vi.fn().mockResolvedValueOnce({sendStatus:"failed"}).mockResolvedValueOnce({sendStatus:"succeeded"});
    const publish=makeSdkWakeSender({send});
    expect(await publish(wake)).toEqual({accepted:false});
    expect(await publish(wake)).toEqual({accepted:true});
    expect(send).toHaveBeenCalledWith("aion.chat.wake.v1",{data:wake});
  });
});
