import { describe, expect, it } from "vitest";
import { boundedGeminiGenerateContentUsage, normalizeGeminiGenerateContentUsage } from "../../src/server/models/gemini-generate-content-usage.js";

const raw={promptTokenCount:100,cachedContentTokenCount:10,candidatesTokenCount:30,thoughtsTokenCount:8,totalTokenCount:138};
describe("Gemini GenerateContent evidence",()=>{
  it("includes thinking in output exactly once and cached input in total input",()=>{
    expect(normalizeGeminiGenerateContentUsage(raw)).toEqual({input:100,cachedInput:10,output:38,reasoning:8});
  });
  it("preserves provable billed reasoning even if a candidate produced no text",()=>{
    expect(normalizeGeminiGenerateContentUsage({promptTokenCount:10,thoughtsTokenCount:4,totalTokenCount:14})).toEqual({
      input:10,cachedInput:0,output:4,reasoning:4,
    });
  });
  it("accepts known count zero, but declines missing, inconsistent, unsafe or unpriced counts",()=>{
    expect(normalizeGeminiGenerateContentUsage({promptTokenCount:0,totalTokenCount:0})).toEqual({
      input:0,cachedInput:0,output:0,reasoning:0,
    });
    for(const value of [null,[],{}, {...raw,totalTokenCount:130}, {...raw,totalTokenCount:undefined},
      {...raw,toolUsePromptTokenCount:1,totalTokenCount:139}, {...raw,promptTokenCount:99.5},
      {...raw,thoughtsTokenCount:null}, {...raw,cachedContentTokenCount:101},
      {promptTokenCount:1,candidatesTokenCount:Number.MAX_SAFE_INTEGER,totalTokenCount:Number.MAX_SAFE_INTEGER}])
      expect(normalizeGeminiGenerateContentUsage(value)).toBeUndefined();
  });
  it("will not accept usage larger than the authorized input or output",()=>{
    expect(boundedGeminiGenerateContentUsage(raw,100,38)?.output).toBe(38);
    for(const [input,output] of [[99,38],[100,37],[NaN,38],[100,Infinity],[100,0]] as const)
      expect(boundedGeminiGenerateContentUsage(raw,input,output)).toBeUndefined();
  });
});
