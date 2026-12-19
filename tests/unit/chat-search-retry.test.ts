import {assertPublicSearchQuery} from "../../src/shared/contracts/public-search-tool.js";
import {describe,it,expect} from "vitest";
import {retryQuery} from "../../src/server/integrations/search/chat-retry.js";
import {searchStatus} from "../../src/server/chat/history.js";

const settled={status:"FAILED",failureCode:"NO_RESULTS",amount:"45"};
const retry=(row:Parameters<typeof retryQuery>[0],query="eventos em Miami",expires=Date.now()+60000)=>
  retryQuery(row,query,query,expires,100,()=>55);
describe("bounded public search refinement",()=>{
  it("uses only a validated public query and respects the combined ceiling",()=>{
    expect(retry(settled)).toBe("eventos em Miami fontes oficiais");
    expect(retry({...settled,amount:"46"})).toBeNull();
    expect(retry(settled,"minha agenda")).toBeNull();
    expect(retry(settled,"a".repeat(240))).toBeNull();
    expect(retry(settled,"eventos",Date.now()-1)).toBeNull();
  });
  it.each([undefined,{...settled,amount:null},{...settled,status:"RECONCILING"},
    {...settled,status:"COMPLETED"},{...settled,failureCode:"SEARCH_TIMEOUT"}])("never repeats uncertain or successful calls %j",row=>{
    expect(retry(row)).toBeNull();
  });
  it("shows the second attempt without exposing identifiers",()=>{
    const result={status:"SOURCES_AVAILABLE",sources:[{}],attempts:["first","second"]};
    expect(searchStatus("CONFIRMED",JSON.stringify({text:JSON.stringify({result})}),"COMPLETED"))
      .toBe("Fontes encontradas na segunda busca");
  });
});

it("distinguishes command documentation from instructions or private context",()=>{
  expect(assertPublicSearchQuery("Como funciona git commit?").ok).toBe(true);
  for(const query of ["commit agora","manual git commit minha senha","manual git commit send","manual git commit commit"]){
    expect(assertPublicSearchQuery(query).ok).toBe(false);
  }
});
it("warns when an explicit search ended without a receipt",()=>{
  expect(searchStatus("NOT_EXECUTED",null,"BLOCKED")).toContain("não executada");
});
