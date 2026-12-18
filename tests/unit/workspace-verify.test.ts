import {afterEach,expect,it,vi} from "vitest";
import {verifyWorkspaceRead} from "../../src/server/integrations/workspace/verify.js";

afterEach(()=>{vi.unstubAllGlobals();});
it.each(["drive","docs","sheets","calendar","contacts","gmail"] as const)("checks %s without returning personal data",async service=>{
  const request=vi.fn(async()=>Response.json({kind:service==="calendar"?"calendar#calendarList":"drive#fileList",messagesTotal:0,totalItems:0,private:"hidden"}));
  vi.stubGlobal("fetch",request);
  expect(await verifyWorkspaceRead(service,"fixture")).toEqual({service,read:true,checkedAt:expect.any(String)});
  expect(request).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^https:\/\/[^/]+\.googleapis\.com\//),expect.objectContaining({method:"GET",redirect:"error",cache:"no-store"}));
});
it.each([200,401,403,500])("rejects invalid receipt or status %i",async status=>{
  vi.stubGlobal("fetch",async()=>Response.json({},{status}));
  await expect(verifyWorkspaceRead("gmail","fixture")).rejects.toThrow(status===401?"RECONNECT":"READ_UNCONFIRMED");
});
