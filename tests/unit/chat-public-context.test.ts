import {describe,it,expect,vi} from "vitest";
import {localClock,unsafeLookup,unsafePublicResearch} from "../../src/server/chat/public-context.js";
import {nativeSearchGrant} from "../../src/server/queue/approved-external-read.js";
import {pageEvidence} from "../../src/server/integrations/public-page/browser.js";
import {config,createNarrationHttp} from "../../netlify/functions/chat-narration.js";

describe("public chat",()=>{
  it("uses the server instant at Miami midnight and the daylight transition",()=>{
    expect(localClock("Tokyo",new Date("2026-12-19T04:05Z"))).toContain("Asia/Tokyo");
    expect(localClock("Miami",new Date("2026-12-19T04:05Z"))).toContain("18/12/2026");
    expect(localClock("Miami",new Date("2026-03-08T06:59Z"))).toContain("01:59");
    expect(localClock("Miami",new Date("2026-03-08T07:00Z"))).toContain("03:00");
  });
  it("keeps privacy checks without treating public topics as triggers",()=>{
    expect(unsafeLookup("Quem assumiu a presidência da empresa?")).toBe(false);
    expect(unsafeLookup("Onde está aberto agora em Miami?")).toBe(false);
    expect(unsafeLookup('Traduza "bares abertos hoje"')).toBe(true);
    expect(unsafeLookup("restaurantes agora 25.1234, -80.1234")).toBe(true);
  });
  it.each([
    "Onde tem um médico perto de mim?",
    "Qual o endereço e telefone das clínicas de North Miami?",
    "What is the address and phone of clinics in Miami?",
    "Doctors near me in Miami",
    "Noticias sobre os resultados das eleições hoje",
    "Horário dos mercados de Miami"
  ])("offers semantic public research for normal questions: %s",query=>{
    expect(unsafePublicResearch(query)).toBe(false);
    expect(nativeSearchGrant(query,{id:"11111111-1111-4111-8111-111111111111",expiresAt:Date.now()+60000})).toMatchObject({
      input:{action:"web.publicSearch",query},dispatchMode:"ON_REQUEST"
    });
  });
  it.each([
    "Qual é o meu endereço?", "Qual o telefone do cliente?",
    "Procure o endereço 123 Ocean Drive", "Doctors near me 25.1234, -80.5678",
    "Meu telefone 305-555-0101", "Leia meus prontuários", "Busque minha localização",
    "Traduza \"qual é o endereço do médico?\"", "Não pesquise telefone de clínica",
    "Search for my private address"
  ])("keeps sensitive data and non-research directives out of public research: %s",query=>{
    expect(unsafePublicResearch(query)).toBe(true);
    expect(nativeSearchGrant(query,{id:"11111111-1111-4111-8111-111111111111",expiresAt:Date.now()+60000})).toBeNull();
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
  it("prefers authorized browser navigation and falls back to static reads without a duplicate browser",async()=>{
    const url="https://www.miami.gov/";
    const env={AION_BROWSER_TOKEN:"fixture",AION_BROWSER_ENDPOINT:"https://render.invalid/"};
    const read=vi.fn(async()=>({url,mediaType:"text/html" as const,excerpt:"Static facts",coverage:"EXTRACTED_TEXT" as const}));
    const send=vi.fn(async()=>Response.json({isolated:true,costMicros:0,status:"OK",finalUrl:url,excerpt:"Rendered facts"}));
    expect(await pageEvidence(url,env,read,send,true)).toMatchObject({url,excerpt:"Rendered facts",coverage:"RENDERED_EXCERPT"});
    expect(send).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    send.mockClear().mockResolvedValueOnce(Response.json({isolated:true,costMicros:0,status:"UNAVAILABLE",finalUrl:url}));
    expect(await pageEvidence(url,env,read,send,true)).toMatchObject({url,excerpt:"Static facts",coverage:"EXTRACTED_TEXT"});
    expect(send).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("routes POST to the narration auth guard",async()=>{
    expect(config.path).toBe("/api/v1/chat/narration");
    const handler=createNarrationHttp("production",{authenticate:async()=>({response:Response.json({code:"UNAUTHORIZED"},{status:401})})});
    const res=await handler(new Request("https://test.invalid/api/v1/chat/narration",{method:"POST"}));
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/json");
  });
});
