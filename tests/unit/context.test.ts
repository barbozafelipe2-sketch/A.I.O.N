import {describe,expect,it} from "vitest";
import {createHash} from "node:crypto";
import {scanContextText} from "../../src/server/chat/context.js";
describe("lossless context coverage",()=>{
  it("preserves UTF-8 offsets, boundaries and hashes",async()=>{
    const original=new TextEncoder().encode("\uFEFFabc🦉def\nend");
    let i=0;const stream=new ReadableStream<Uint8Array>({pull(c){if(i===original.length)c.close();else c.enqueue(original.slice(i,++i));}});
    const r=await scanContextText(stream,4,5);
    expect(r.text).toBeNull();expect(r.bytes).toBe(original.length);expect(r.sha256).toBe(createHash("sha256").update(original).digest("hex"));
    let offset=0;for(const part of r.chunks){expect(part.offset).toBe(offset);const b=original.slice(offset,offset+part.bytes);expect(()=>new TextDecoder("utf-8",{fatal:true}).decode(b)).not.toThrow();expect(part.sha256).toBe(createHash("sha256").update(b).digest("hex"));offset+=part.bytes;}
    expect(offset).toBe(original.length);
  });
  it("preserves all whitespace when the original fits",async()=>{expect((await scanContextText(new Response("  original\n").body!,100,8)).text).toBe("  original\n");});
});
