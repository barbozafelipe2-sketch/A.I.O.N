import {describe,expect,it} from "vitest";
import {projectPublicSearch} from "../../src/server/integrations/search/public-evidence.js";

// Adapted from the public-evidence and explicit-unavailability scenarios in Zeus.
// No model, provider, query dispatch or browser is used.
const now="2026-12-14T00:00:00.000Z", earlier="2026-12-13T00:00:00.000Z";
describe("Phase 5A public source evidence",()=>{
  it("does not turn unavailable searches or source-free answers into verification",()=>{
    expect(projectPublicSearch({status:"TIMEOUT"})).toEqual({status:"TIMEOUT",sources:[]});
    expect(projectPublicSearch({status:"COMPLETED",searchedAt:now,sources:[]})).toEqual({status:"NO_USABLE_SOURCES",sources:[]});
  });
  it("keeps retrieval and publication dates separate and does not copy instruction text",()=>{
    expect(projectPublicSearch({status:"COMPLETED",searchedAt:now,sources:[
      {url:"https://www.example.com/notice#one",title:"Venue notice",publishedAt:earlier,snippet:"source body"},
      {url:"https://www.example.com/notice#two",title:"Duplicate"},
      {url:"https://www.example.com/events",title:"Events",publishedAt:"2099-12-13T00:00:00.000Z"},
    ]})).toEqual({status:"SOURCES_AVAILABLE",searchedAt:now,sources:[
      {url:"https://www.example.com/notice",title:"Venue notice",publishedAt:earlier},
      {url:"https://www.example.com/events",title:"Events",publishedAt:null},
    ]});
  });
  it("ignores unsuitable link types and bounds the rendered set",()=>{
    const sources=[...["mailto:contact@example.com","http://www.example.com","https://127.0.0.1",
      "https://docs.internal","https://name@www.example.com"].map(url=>({url,title:"Invalid"})),
      ...Array.from({length:15},(_,i)=>({url:"https://www.example.com/notice/"+i,title:"Notice"}))];
    expect(projectPublicSearch({status:"COMPLETED",searchedAt:now,sources}).sources).toHaveLength(8);
    expect(projectPublicSearch({status:"COMPLETED",searchedAt:"unknown",sources})).toMatchObject({status:"NO_USABLE_SOURCES"});
  });
});

it("never converts a partial provider envelope or private signed reference into public evidence",()=>{
  expect(projectPublicSearch(undefined)).toEqual({status:"UNAVAILABLE",sources:[]});
  expect(projectPublicSearch({status:"MISFORMED"})).toEqual({status:"UNAVAILABLE",sources:[]});
  expect(projectPublicSearch({status:"COMPLETED",searchedAt:now})).toEqual({status:"NO_USABLE_SOURCES",sources:[]});
  const result=projectPublicSearch({status:"COMPLETED",searchedAt:now,sources:[
    {url:"https://www.example.com/private-download?signature=fixture",title:"Temporary download"},
    {url:"https://www.example.com/news?id=44",title:"Public news"},
  ]});
  expect(result.sources.map(source=>source.url)).toEqual(["https://www.example.com/news?id=44"]);
});
