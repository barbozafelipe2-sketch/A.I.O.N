import {expect,it,vi} from "vitest";
import {publicPageTarget,publicPageFromMessage} from "../../src/shared/contracts/public-page.js";
import {readPublicPage} from "../../src/server/integrations/public-page/reader.js";

const target="https://docs.openai.com/reference";
const body=(value:string)=>new TextEncoder().encode(value);
const resolve=async()=>["1.1.1.1"];

it("pins one reviewed external address and exposes only text evidence without rendering scripts",async()=>{
  const request=vi.fn(async()=>({mediaType:"text/html" as const,body:body(
    "<title>Ignored</title><article><h1>Current status</h1><script>Never execute</script><p>Active &amp; healthy.</p><p hidden>Hidden</p></article>")}));
  const result=await readPublicPage(target,{resolve,request});
  expect(request).toHaveBeenCalledWith(new URL(target),"1.1.1.1");
  expect(result).toEqual({url:target,mediaType:"text/html",excerpt:"Current status\nActive & healthy.",coverage:"EXTRACTED_TEXT"});
});

it("declines non-public destination addresses before network I/O",async()=>{
  const request=vi.fn(async()=>({mediaType:"text/plain" as const,body:body("must never be delivered")}));
  await expect(readPublicPage(target,{resolve:async()=>["1.1.1.1","127.0.0.1"],request})).rejects.toThrow("DESTINATION");
  await expect(readPublicPage(target,{resolve:async()=>["::1"],request})).rejects.toThrow("DESTINATION");
  expect(request).not.toHaveBeenCalled();
});

it("restricts the actual source and reports clipped excerpts",async()=>{
  expect(publicPageTarget("https://user@docs.openai.com/reference")).toBeNull();
  expect(publicPageTarget("https://docs.openai.com/reference?private=fixture")).toBeNull();
  expect(publicPageTarget("http://docs.openai.com/reference")).toBeNull();
  const result=await readPublicPage(target,{resolve,request:async()=>({mediaType:"text/plain",body:body("é".repeat(4_000))})});
  expect(result.coverage).toBe("EXCERPT_ONLY");
  expect(Buffer.byteLength(result.excerpt)).toBeLessThanOrEqual(3400);
});

it("recognizes the exact HTTPS source inside a natural request, never a guessed or specialized source",()=>{
  expect(publicPageFromMessage("Qual é a informação mais importante [nesta página](https://docs.openai.com/reference)?")).toBe(target);
  expect(publicPageFromMessage("Compare https://docs.openai.com/reference com https://openai.com/")).toBeNull();
  expect(publicPageFromMessage("> https://docs.openai.com/reference")).toBeNull();
  expect(publicPageFromMessage("Leia https://github.com/example/repo")).toBeNull();
  expect(publicPageFromMessage("Leia https://drive.google.com/drive/folders/example")).toBeNull();
});

it("selects a relevant literal excerpt below long navigation without inventing a result",async()=>{
  const html="<main>"+("<p>Unrelated navigation information and general policies</p>".repeat(120))+
    "<p>North Miami Primary Care • 123 Ocean Avenue • 305-555-0110</p></main>";
  const result=await readPublicPage(target,{resolve,query:"Primary care North Miami",request:async()=>({mediaType:"text/html",body:body(html)})});
  expect(result.excerpt).toContain("North Miami Primary Care");
  expect(result.coverage).toBe("EXCERPT_ONLY");
});
