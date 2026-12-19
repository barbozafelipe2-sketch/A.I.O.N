import {describe,expect,it,vi} from "vitest";
import {linkedMainWriteAllowed} from "../../src/server/integrations/github/linked-main-permission.js";

const app="aion",repo="owner/aion";
const installation={id:42,app_slug:app,suspended_at:null,account:{login:"Owner"},permissions:{contents:"write"}};
const installed=(items:unknown[]=[installation])=>({total_count:items.length,installations:items});
const repos=(items:unknown[])=>({total_count:items.length,repositories:items});
const allowed={full_name:"Owner/Aion",permissions:{push:true}};
function mock(a:unknown,b:unknown){return vi.fn(async (path:string)=>path.includes("/repositories?")?b:a);}
describe("preflight GitHub App for direct main commit",()=>{
  it("uses the existing linked account's exact installation and repository push grant",async()=>{
    const read=mock(installed(),repos([allowed]));
    expect(await linkedMainWriteAllowed(repo,app,read)).toBe(true);
    expect(read.mock.calls.map(([path])=>path)).toEqual(["/user/installations?per_page=100&page=1","/user/installations/42/repositories?per_page=100&page=1"]);
  });
  it("does not use a read-only, suspended or different App installation",async()=>{
    const read=mock(installed([{...installation,id:1,permissions:{contents:"read"}},
      {...installation,id:2,suspended_at:"2026-12-18"},{...installation,id:3,app_slug:"other"}]),repos([allowed]));
    expect(await linkedMainWriteAllowed(repo,app,read)).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("refuses a different repository, missing user push grant, and malformed responses",async()=>{
    for(const target of [{...allowed,full_name:"owner/unrelated"},{full_name:repo},{...allowed,permissions:{push:false}}])
      expect(await linkedMainWriteAllowed(repo,app,mock(installed(),repos([target])))).toBe(false);
    expect(await linkedMainWriteAllowed(repo,app,mock({installations:[]},repos([allowed])))).toBe(false);
  });
});
