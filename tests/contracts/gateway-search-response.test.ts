import {describe,expect,it} from "vitest";
import {completedPublicSearch,projectGatewaySearchResponse} from "../../src/server/integrations/search/gateway-response";

const observedAt="2026-12-13T21:00:00.000Z";
const call={type:"web_search_call",status:"completed",action:{type:"search"}};
const citation={
  type:"url_citation",
  url:"https://example.org/report#source",
  title:"Published report",
  publishedAt:"2026-12-12T00:00:00.000Z",
};
function message(annotations:unknown[]=[citation]){
  return {
    type:"message",role:"assistant",status:"completed",
    content:[{type:"output_text",text:"Untrusted model text",annotations}],
  };
}
function success(output:unknown[]){
  return projectGatewaySearchResponse({httpStatus:200,body:{status:"completed",output},observedAt});
}

describe("Phase 5A Gateway evidence contract",()=>{
  it("distinguishes gateway connectivity from a confirmed provider search",()=>{
    expect(completedPublicSearch({status:"completed",output:[call,message([])]})).toBe(true);
    for(const output of [[message()],[{...call,status:"in_progress"}],[{...call,action:{type:"open_page"}}],
      [call,{...call,status:"failed"}]])expect(completedPublicSearch({status:"completed",output})).toBe(false);
    expect(completedPublicSearch({status:"incomplete",output:[call]})).toBe(false);
  });
  it("requires a completed search and emits bounded evidence, never model text or an invented date",()=>{
    expect(success([call,message([citation,citation,{...citation,url:"https://example.org/private?token=internal"}])])).toEqual({
      status:"SOURCES_AVAILABLE",searchedAt:observedAt,
      sources:[{url:"https://example.org/report",title:"Published report",publishedAt:null}],
    });
  });

  it("does not count uncoupled model citations, opened pages or malformed source listings as completed search evidence",()=>{
    for(const output of [
      [message()],
      [{...call,action:{type:"open_page"}},message()],
      [{...call,action:{...call.action,sources:[citation]}},message([])],
      [call,{...message(),role:"user"}],
    ]){
      expect(success(output)).toEqual({status:"NO_USABLE_SOURCES",sources:[]});
    }
  });

  it("uses actual provider discovery URLs without promoting them into attributed claims",()=>{
    expect(success([{...call,action:{type:"search",sources:[
      {type:"url",url:"https://insurance.example.org/north-miami"},
      {type:"url",url:"https://insurance.example.org/private?token=secret"},
      {type:"feed",url:"https://sports.example.org/"},
    ]}},message([])])).toEqual({status:"SOURCES_AVAILABLE",searchedAt:observedAt,sources:[
      {url:"https://insurance.example.org/north-miami",title:"insurance.example.org",publishedAt:null,discoveryOnly:true},
    ]});
    expect(success([{...call,action:{type:"search",sources:[{type:"url",url:"https://example.org/report"}]}},message()])).toMatchObject({
      sources:[{url:"https://example.org/report",title:"Published report"}],
    });
  });
  it("does not accept partial or malformed success frames",()=>{
    for(const body of [
      null,{status:"incomplete",output:[call,message()]},{status:"completed",output:null},
      {status:"completed",output:[call,{...call,status:"failed"},message()]},
      {status:"completed",output:Array(65).fill(call)},
    ]){
      expect(projectGatewaySearchResponse({httpStatus:200,body,observedAt})).toEqual({status:"UNAVAILABLE",sources:[]});
    }
  });

  it.each([[401,"PERMISSION_DENIED"],[403,"PERMISSION_DENIED"],[429,"RATE_LIMIT"],[503,"UNAVAILABLE"],[504,"TIMEOUT"]] as const)(
    "classifies HTTP %s without reading provider output",
    (httpStatus,status)=>{
      const receipt={httpStatus,observedAt,get body():never{throw Error("should not read body");}};
      expect(projectGatewaySearchResponse(receipt)).toEqual({status,sources:[]});
    },
  );

  it("handles transport timeout and an invalid receipt time without offering any sources",()=>{
    expect(projectGatewaySearchResponse({timedOut:true})).toEqual({status:"TIMEOUT",sources:[]});
    expect(projectGatewaySearchResponse({
      httpStatus:200,body:{status:"completed",output:[call,message()]},observedAt:"now",
    })).toEqual({status:"NO_USABLE_SOURCES",sources:[]});
  });
});
