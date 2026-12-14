import {randomUUID} from "node:crypto";
import {describe,expect,it} from "vitest";
import {PrivateObjectStore,type ImmutableBlobDriver} from "../../src/server/storage/private-object-store.js";

// Adapted from Zeus Proxy's file-download-integrity acceptance scenario.
describe("private object read-back",()=>{
  it("rejects equal-length altered bytes and does not resolve the same artifact under another owner",async()=>{
    const values=new Map<string,ArrayBuffer>();
    const memory:ImmutableBlobDriver={
      async get(key){return values.get(key)??null;},
      async set(key,value){if(values.has(key))return {modified:false};values.set(key,value);return {modified:true};},
    };
    const store=new PrivateObjectStore(memory,256);
    const scope={userId:randomUUID(),objectId:randomUUID(),partNo:1};
    const bytes=new TextEncoder().encode("aion");
    const {ref,sha256}=await store.put(scope,bytes);
    expect(await store.read(scope,sha256)).toEqual(bytes);
    expect(await store.read({...scope,userId:randomUUID()},sha256)).toBeNull();
    const altered=new TextEncoder().encode("axon");
    expect(altered.byteLength).toBe(bytes.byteLength);
    values.set(ref,altered.buffer);
    await expect(store.read(scope,sha256)).rejects.toThrow("OBJECT_INTEGRITY");
  });
});
