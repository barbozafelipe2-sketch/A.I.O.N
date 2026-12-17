import {afterEach,describe,expect,it,vi} from "vitest";
import {executeGoogleRead} from "../../src/server/integrations/hosted-read.js";

const body=(text:string)=>({content:[{paragraph:{elements:[{textRun:{content:text}}]},metadata:{textRun:{content:"excluded"}}}]});
const read=(data:object)=>{
  const fetch=vi.fn(async(url:URL)=>{
    expect(url.searchParams.get("includeTabsContent")).toBe("true");
    return Response.json({documentId:"authorized",title:"Fixture",...data});
  });
  vi.stubGlobal("fetch",fetch);
  return executeGoogleRead({action:"docs.get",fileId:"authorized"},async()=>"fixture");
};
afterEach(()=>{vi.unstubAllGlobals();});
describe("Google Docs read scope",()=>{
  it("reads nested tabs in order without duplicating the legacy body",async()=>{
    const result=await read({body:body("legacy"),tabs:[{title:"First",documentTab:{body:body("one")},
      childTabs:[{title:"Child",documentTab:{body:body("two")}}]},{title:"Last",documentTab:{body:body("three")}}]});
    expect(result).toMatchObject({text:"First\none\n\nChild\ntwo\n\nLast\nthree",truncated:false});
  });
  it("refuses a different document",async()=>{
    await expect(read({documentId:"other",body:body("other")})).rejects.toThrow("INVALID_RESPONSE");
  });
  it("reports the limit without splitting an emoji",async()=>{
    const text="a".repeat(99999);
    const result=await read({body:body(text+"🦉")}) as {text:string;truncated:boolean};
    expect(result.truncated).toBe(true);
    expect(result.text===text).toBe(true);
  });
});
