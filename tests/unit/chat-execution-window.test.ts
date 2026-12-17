import {describe,expect,it} from "vitest";
import {chatExecutionWindow,chatLeaseSeconds,MAX_CHAT_TIMEOUT_MS} from "../../src/server/queue/chat-execution-window.js";

describe("chat execution window",()=>{
  it("keeps legacy transport on a two-minute request and a three-minute lease",()=>{
    expect(chatExecutionWindow("awl","600000")).toEqual({timeoutMs:120000,leaseSeconds:180});
  });
  it("allows the native worker five minutes by default and a matching longer lease",()=>{
    expect(chatExecutionWindow("native")).toEqual({timeoutMs:300000,leaseSeconds:360});
  });
  it("supports bounded tuning without approaching the 15-minute background ceiling",()=>{
    expect(chatExecutionWindow("native","600000")).toEqual({timeoutMs:MAX_CHAT_TIMEOUT_MS,leaseSeconds:660});
    expect(chatExecutionWindow("native","175001")).toEqual({timeoutMs:175001,leaseSeconds:236});
    expect(chatLeaseSeconds(1000)).toBe(180);
  });
  it.each(["0","999","600001","1e5","-300000"," ","Infinity"])("falls back instead of disabling chat for invalid value %s",value=>{
    expect(chatExecutionWindow("native",value)).toEqual(chatExecutionWindow("native"));
  });
});
