import {afterEach,describe,expect,it,vi} from "vitest";
import {requestSources,type SearchConfig} from "../../src/server/integrations/search/transport.js";

const gateway:SearchConfig={
  endpoint:new URL("https://gateway.example.org/v1/responses"),
  key:"fixture-only",
  tariff:{modelId:"fixture",slotVersion:"terra:fixture",pricingVersion:"fixture",maxInitialInputTokens:16000,
    maxInputTokensPerToolCall:1000,maxOutputTokens:1000,maxToolCalls:1,inputMicrousdPerMillion:1000,
    outputMicrousdPerMillion:1000,toolFeeMicrousdPerCall:1000}
};
const permit={
  ref:{userId:"fixture-user",operationId:"fixture-operation",attemptNo:1,reservationId:"fixture-reservation"},
  body:{model:"fixture",input:"clinic in North Miami",tools:[{type:"web_search"}] as const,tool_choice:"required" as const,
    max_output_tokens:1000,max_tool_calls:1,store:false as const,stream:false as const,include:["web_search_call.action.sources"] as const}
};
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
const completed=(output:unknown[])=>({status:"completed",usage:{input_tokens:10,output_tokens:10},output});
const call={type:"web_search_call",status:"completed",action:{type:"search",sources:[{type:"url",url:"https://example.org/clinic"}]}};

describe("runtime web proof without exposing the request",()=>{
  it("records actual public search proof only after the provider returns the completed action",async()=>{
    const log=vi.spyOn(console,"log").mockImplementation(()=>{});
    const fetchMock=vi.fn(async()=>Response.json(completed([call])));
    vi.stubGlobal("fetch",fetchMock);
    expect((await requestSources(gateway,permit)).evidence.status).toBe("SOURCES_AVAILABLE");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const lines=log.mock.calls.map(([line])=>JSON.parse(line));
    expect(lines.map(line=>line.outcome)).toEqual(["DISPATCHED","HTTP_200","SEARCH_CONFIRMED_WITH_SOURCES"]);
    expect(JSON.stringify(lines)).not.toMatch(/fixture-only|fixture-user|fixture-reservation|North Miami|example\.org/);
  });
  it("does not equate a successful gateway response with a live search",async()=>{
    const log=vi.spyOn(console,"log").mockImplementation(()=>{});
    vi.stubGlobal("fetch",vi.fn(async()=>Response.json(completed([]))));
    const result=await requestSources(gateway,permit);
    expect(result.evidence.status).toBe("NO_USABLE_SOURCES");
    expect(log.mock.calls.map(([line])=>JSON.parse(line).outcome)).toEqual(["DISPATCHED","HTTP_200","SEARCH_NOT_CONFIRMED"]);
  });
  it("reports a provider denial without logging response data or retrying",async()=>{
    const log=vi.spyOn(console,"log").mockImplementation(()=>{});
    const fetchMock=vi.fn(async()=>new Response("private error payload",{status:403}));
    vi.stubGlobal("fetch",fetchMock);
    await expect(requestSources(gateway,permit)).rejects.toThrow("GATEWAY_UNCONFIRMED");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.map(([line])=>JSON.parse(line).outcome)).toEqual(["DISPATCHED","HTTP_403"]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private error payload");
  });
});
