import {describe,expect,it} from "vitest";
import {buildCitedSynthesis} from "../../src/server/integrations/search/synthesis.js";
import {classifySearchCosts} from "../../src/server/integrations/search/cost-reconciliation.js";
import type {PublicSearchEvidence} from "../../src/server/integrations/search/public-evidence.js";
import type {JournalEntry} from "../../src/server/journal/journal.js";

const evidence:PublicSearchEvidence={status:"SOURCES_AVAILABLE",searchedAt:"2026-01-01T00:00:00.000Z",sources:[
  {url:"https://example.com/a",title:"A",publishedAt:"2025-12-31T00:00:00.000Z"},
  {url:"https://example.org/b",title:"B",publishedAt:null},
]};

describe("search synthesis with sources (F05)",()=>{
  it("accepts a synthesis whose citations are all in the evidence",()=>{
    const result=buildCitedSynthesis(evidence,{text:"Answer.",citations:[{url:"https://example.com/a"}]});
    expect(result).toEqual({status:"CITED",text:"Answer.",
      sources:[{title:"A",url:"https://example.com/a",publishedAt:"2025-12-31T00:00:00.000Z"}]});
  });
  it("rejects citations outside the evidence allowlist",()=>{
    const result=buildCitedSynthesis(evidence,{text:"Answer.",citations:[{url:"https://invented.example/x"}]});
    expect(result).toEqual({status:"UNCITED",unknownUrls:["https://invented.example/x"]});
  });
  it("reports NO_SOURCES when the evidence has none",()=>{
    const empty:PublicSearchEvidence={status:"NO_USABLE_SOURCES",sources:[]};
    expect(buildCitedSynthesis(empty,{text:"x",citations:[]})).toEqual({status:"NO_SOURCES"});
  });
});

const entry=(kind:JournalEntry["kind"],state:JournalEntry["state"],op="op1",attemptNo=1):JournalEntry=>({
  eventKey:`${op}:${attemptNo}:${kind}`,kind,operationId:op,attemptNo,hash:"h",maxCostMicrousd:5000,
  state,recordedAt:0,metadata:{},
});

describe("search cost reconciliation (F05)",()=>{
  it("classifies settled, held and resolvable operations",()=>{
    const states=classifySearchCosts([
      entry("INTENT","RECORDED","op1"),entry("RECEIPT","CONFIRMED","op1"),
      entry("INTENT","RECORDED","op2"),entry("RECEIPT","UNCERTAIN","op2"),
      entry("INTENT","RECORDED","op3"),entry("RECEIPT","UNCERTAIN","op3"),entry("LATE_RECEIPT","RECORDED","op3"),
    ]);
    expect(states).toEqual([
      {operationId:"op1",state:"SETTLED",attemptNo:1},
      {operationId:"op2",state:"UNCERTAIN_HELD",attemptNo:1,maxCostMicrousd:5000},
      {operationId:"op3",state:"RESOLVABLE",attemptNo:1,lateReceiptKey:"op3:1:LATE_RECEIPT"},
    ]);
  });
});
