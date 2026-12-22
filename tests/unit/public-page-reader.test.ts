import {expect,it,vi} from "vitest";
import {publicPageTarget,publicPageFromMessage} from "../../src/shared/contracts/public-page.js";
import {readPublicPage,readPublicBrowserSnapshot,publicBrowserSnapshot} from "../../src/server/integrations/public-page/reader.js";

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

it("makes policy-free snapshots inert before handing any content to Browserbase",async()=>{
  const html='<title>Public title</title><main><h1>Public facts</h1><script>UNTRUSTED_SCRIPT</script>'
    +'<meta http-equiv="refresh" content="0;url=https://internal.test"><link rel="preconnect" href="https://internal.test">'
    +'<a href="https://internal.test" onclick="fetch(1)">Open</a><img src="https://internal.test">'
    +'<form action="https://internal.test"><input type="password"></form><p aria-hidden="true">PRIVATE_MARKER</p>'
    +'<p>&lt;script&gt;literal&lt;/script&gt;</p></main>';
  const request=vi.fn(async()=>({mediaType:"text/html" as const,body:body(html)}));
  const snapshot=await readPublicBrowserSnapshot(target,{resolve,request});
  expect(request).toHaveBeenCalledWith(new URL(target),"1.1.1.1");
  expect(snapshot).toContain("<h1>Public facts</h1>");
  expect(snapshot).toContain("<a>Open</a>");
  expect(snapshot).toContain('<input type="password" disabled>');
  expect(snapshot).toContain("&lt;script&gt;literal&lt;/script&gt;");
  expect(snapshot).not.toMatch(/internal\.test|UNTRUSTED_SCRIPT|PRIVATE_MARKER|onclick=|<form|<script|<img|<link/i);
  expect(publicBrowserSnapshot('<p style="background:url(https://internal.test)">A</p>')).not.toContain("internal.test");
  await expect(readPublicBrowserSnapshot(target,{resolve:async()=>["127.0.0.1"],request})).rejects.toThrow("DESTINATION");
  expect(request).toHaveBeenCalledTimes(1);
});
