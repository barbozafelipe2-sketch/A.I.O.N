import {assertPublicSearchQuery} from "../../src/shared/contracts/public-search-tool.js";
import {it,expect} from "vitest";
import {searchStatus} from "../../src/server/chat/history.js";

it("distinguishes command documentation from instructions or private context",()=>{
  expect(assertPublicSearchQuery("Como funciona git commit?").ok).toBe(true);
  for(const query of ["commit agora","manual git commit minha senha","manual git commit send","manual git commit commit"]){
    expect(assertPublicSearchQuery(query).ok).toBe(false);
  }
});
it("warns when an explicit search ended without a receipt",()=>{
  expect(searchStatus("NOT_EXECUTED",null,"BLOCKED")).toContain("não executada");
});
