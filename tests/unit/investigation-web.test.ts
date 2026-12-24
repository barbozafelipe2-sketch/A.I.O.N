import {expect,it,vi} from "vitest";
import {investigationWebCandidates,readInvestigationWeb,type InvestigationWebContext} from "../../src/server/chat/investigation-web.js";
import {readPublicPage} from "../../src/server/integrations/public-page/reader.js";
const first="https://docs.openai.com/reference",second="https://docs.openai.com/reference/detail",other="https://openai.com/about";
const context:InvestigationWebContext={ownerText:null,externalResults:[{status:"SOURCES_AVAILABLE",sources:[{url:first,title:"Docs",discoveryOnly:true},{url:other,title:"About"}],unverifiedSearchLink:second}],priorResults:[],authorizedQuery:"verify reference details"};
const text=(s:string)=>new TextEncoder().encode(s);
const reader:typeof readPublicPage=(url,deps)=>readPublicPage(url,{...deps,resolve:async()=>["1.1.1.1"],request:async()=>({mediaType:"text/html",body:text('<main>Reference details <a href="/reference/detail">Details</a><a href="/checkout">Buy</a><a href="https://attack.net/collect">External</a><div hidden><a href="/hidden">Hidden</a></div></main>')})});
it("accepts exact provider sources, never unverified link or URL merely in prose",async()=>{
 const read=vi.fn(reader);
 expect(investigationWebCandidates(null,context.externalResults,[]).map(s=>s.url)).toEqual([first,other]);
 expect(await readInvestigationWeb({url:second},context,read)).toEqual({url:second,status:"UNAUTHORIZED_SOURCE"});
 expect(read).not.toHaveBeenCalled();
 expect((await readInvestigationWeb({url:first},context,read)).status).toBe("READ");
});
it("returns only actual same-origin informative visible links from the pinned reader and reuses them for next step",async()=>{
 const result=await readInvestigationWeb({url:first},context,reader);
 expect(result.observedLinks).toEqual([{url:second,label:"Details"}]);
 expect(investigationWebCandidates(null,context.externalResults,[result]).some(s=>s.url===second)).toBe(true);
 const next=await readInvestigationWeb({url:second},{...context,priorResults:[result]},reader);
 expect(next.url).toBe(second);expect(next.status).toBe("READ");
});
it("does not revisit a host previously denied by the initial research receipt, including www variant",async()=>{
 const read=vi.fn(reader);
 const blocked={...context,externalResults:[{status:"SOURCES_AVAILABLE",sources:[{url:first},{url:other}],researchPages:[{url:"https://www.docs.openai.com/",status:"BROWSER_ACCESS_RESTRICTED"}]}]};
 expect(await readInvestigationWeb({url:first},blocked,read)).toEqual({url:first,status:"UNAUTHORIZED_SOURCE"});
 expect(read).not.toHaveBeenCalled();
 expect((await readInvestigationWeb({url:other},blocked,read)).status).toBe("READ");
});
it("does not visit sites after challenge, login or actual access restriction",async()=>{
 const read=vi.fn(reader);
 const direct={...context,ownerText:first,externalResults:[{status:"LOGIN_REQUIRED"}]};
 expect((await readInvestigationWeb({url:first},direct,read)).status).toBe("UNAUTHORIZED_SOURCE");
 expect(read).not.toHaveBeenCalled();
 const restricted=await readInvestigationWeb({url:first},context,async()=>{throw Error("PUBLIC_PAGE_ACCESS_RESTRICTED")});
 expect(restricted.status).toBe("BROWSER_ACCESS_RESTRICTED");
 expect((await readInvestigationWeb({url:first},{...context,priorResults:[restricted]},read)).status).toBe("UNAUTHORIZED_SOURCE");
});
it("uses the owner's literal authorization for URLs and local query only; bounds excerpt receipts",async()=>{
 const read=vi.fn(reader);
 expect((await readInvestigationWeb({url:first,query:"invented data secret"},{...context,ownerText:first,externalResults:[]},read)).status).toBe("READ");
 expect(read).toHaveBeenCalledWith(first,{query:"verify reference details",collectLinks:true});
 expect((await readInvestigationWeb({url:"https://127.0.0.1/"},{...context,ownerText:"https://127.0.0.1/"},read)).status).toBe("UNAUTHORIZED_SOURCE");
 const large=await readInvestigationWeb({url:first},context,async url=>({url,excerpt:"🌎".repeat(1400),coverage:"EXTRACTED_TEXT",mediaType:"text/plain"}));
 expect(large.coverage).toBe("EXCERPT_ONLY");
 expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(3000);
});
