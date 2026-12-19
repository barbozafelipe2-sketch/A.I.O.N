import {describe,it,expect,vi} from "vitest";
import {localClock,lookupRoute} from "../../src/server/chat/public-context.js";
import {pageEvidence} from "../../src/server/integrations/public-page/browser.js";
import {config,createNarrationHttp} from "../../netlify/functions/chat-narration.js";

describe("public chat",()=>{
  it("uses the server instant at Miami midnight and the daylight transition",()=>{
    expect(localClock("Tokyo",new Date("2026-12-19T04:05Z"))).toContain("Asia/Tokyo");
    expect(localClock("Miami",new Date("2026-12-19T04:05Z"))).toContain("18/12/2026");
    expect(localClock("Miami",new Date("2026-03-08T06:59Z"))).toContain("01:59");
    expect(localClock("Miami",new Date("2026-03-08T07:00Z"))).toContain("03:00");
  });
  it("separates current facts, clock, examples and public followups",()=>{
    expect(lookupRoute("Onde está aberto agora em Miami?")).toBe("SEARCH");
    expect(lookupRoute("Que horas são em Miami?")).toBe("CLOCK");
    expect(lookupRoute("E os que fecham depois da meia-noite?",true)).toBe("SEARCH");
    expect(lookupRoute("E os que fecham depois da meia-noite?")).toBe("OPTIONAL");
    expect(lookupRoute('Traduza "bares abertos hoje"')).toBe("PRIVATE");
    expect(lookupRoute("restaurantes agora 25.1234, -80.1234")).toBe("PRIVATE");
  });
  it("only renders an empty page with an approved isolated free renderer",async()=>{
    const url="https://www.miami.gov/";
    const read=async()=>{throw Error("PUBLIC_PAGE_NO_USABLE_TEXT");};
    const send=vi.fn(async()=>Response.json({isolated:true,costMicros:0,status:"OK",finalUrl:url,excerpt:"Public hours"}));
    expect(await pageEvidence(url,{},read,send)).toEqual({status:"UNAVAILABLE"});
    expect(send).not.toHaveBeenCalled();
    const env={AION_BROWSER_HOMOLOGATED:"1",AION_BROWSER_TOKEN:"fixture",AION_BROWSER_ENDPOINT:"https://render.invalid/"};
    expect(await pageEvidence(url,env,read,send)).toMatchObject({url,excerpt:"Public hours"});
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("routes POST to the narration auth guard",async()=>{
    expect(config.path).toBe("/api/v1/chat/narration");
    const handler=createNarrationHttp("production",{authenticate:async()=>({response:Response.json({code:"UNAUTHORIZED"},{status:401})})});
    const res=await handler(new Request("https://test.invalid/api/v1/chat/narration",{method:"POST"}));
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/json");
  });
});
