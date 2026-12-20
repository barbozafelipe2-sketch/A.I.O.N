import {describe, expect, it, vi} from "vitest";
import {makeNativeChatSender,readNativeChatWake,nativeChatPath,makeNativeMissionToolSender,nativeMissionToolEvent,unpackNativeBackgroundWake} from "@server/queue/native-chat-transport.js";
import type {Wake} from "@server/queue/outbox.js";
const key="f".repeat(64);
const env={AION_NATIVE_CHAT_BACKGROUND_ENABLED:"1",AION_NATIVE_CHAT_BACKGROUND_KEY:key,AION_HOSTED_CHAT_RECOVERY_ENABLED:"1"};
const wake:Wake={schemaVersion:1,eventId:"e",taskId:"t",expectedVersion:1,environment:"production"};

describe("native chat wake transport",()=>{
  it("sends only a wake to the same site; accepts only Netlify's scheduling 202",async()=>{
    const request=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null,{status:202})).mockResolvedValueOnce(new Response(null,{status:200}));
    const send=makeNativeChatSender("https://fixture.example",env,request);
    await expect(send(wake)).resolves.toEqual({accepted:true});
    const [url,options]=request.mock.calls[0]!;
    expect(String(url)).toBe("https://fixture.example"+nativeChatPath);
    expect(options).toMatchObject({method:"POST",redirect:"error",body:JSON.stringify(wake)});
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    await expect(send(wake)).resolves.toEqual({accepted:false});
  });

  it("fails closed if durable scheduled recovery is unavailable",async()=>{
    const request=vi.fn<typeof fetch>();
    const send=makeNativeChatSender("https://fixture.example",{...env,AION_HOSTED_CHAT_RECOVERY_ENABLED:"0"},request);
    await expect(send(wake)).resolves.toEqual({accepted:false});
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects unsigned, wrong-token, and oversized bodies before executor validation",async()=>{
    const invoke=(token:string,body:string)=>readNativeChatWake(new Request("https://fixture.example"+nativeChatPath,{
      method:"POST",headers:{authorization:token,"content-type":"application/json"},body,
    }),env);
    await expect(invoke("",JSON.stringify(wake))).resolves.toBeNull();
    await expect(invoke("Bearer "+"e".repeat(64),JSON.stringify(wake))).resolves.toBeNull();
    await expect(invoke("Bearer "+key,"x".repeat(2049))).resolves.toBeNull();
    await expect(invoke("Bearer "+key,JSON.stringify(wake))).resolves.toEqual(wake);
  });
});

describe("in-project mission tool wake",()=>{
  it("uses the existing authenticated function with only persisted operation identifiers",async()=>{
    const data={schemaVersion:1,taskId:"task",stepId:"step",operationId:"operation"};
    const request=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null,{status:202}));
    const send=makeNativeMissionToolSender("https://fixture.example",env,request);
    await expect(send(data)).resolves.toEqual({accepted:true});
    const [url,options]=request.mock.calls[0]!;
    expect(String(url)).toBe("https://fixture.example"+nativeChatPath);
    const incoming=await readNativeChatWake(new Request(url,options),env);
    expect(unpackNativeBackgroundWake(incoming)).toEqual({event:nativeMissionToolEvent,data});
  });

  it("keeps legacy chat payloads distinct from mission envelopes",()=>{
    expect(unpackNativeBackgroundWake(wake)).toEqual({event:"aion.chat.wake.v1",data:wake});
    const malformed={event:nativeMissionToolEvent,data:{},extra:true};
    expect(unpackNativeBackgroundWake(malformed).event).toBe("aion.chat.wake.v1");
  });
});
