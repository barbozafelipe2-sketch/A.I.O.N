import {expect,it} from "vitest";
import {fitContinuationSuffix} from "../../src/server/chat/context.js";

it("continues from the verified UTF-8 ending without exposing the omitted prefix or overfilling the window",()=>{
  const text="omitted-private-prefix ".repeat(200)+"💜".repeat(100)+'"end"';
  const prior=[{role:"USER" as const,text:"continue"}],next={role:"SYSTEM" as const,text:"continue exactly"};
  const result=fitContinuationSuffix(text,520,prior,next)!;
  expect(result.tail.text).toMatch(/"end"$/);
  expect(result.tail.text.includes("omitted-private-prefix")).toBe(false);
  expect(result.tail.text.includes("\uFFFD")).toBe(false);
  expect(result.totalBytes).toBe(Buffer.byteLength(text));
  expect(result.shownBytes).toBe(Buffer.byteLength(result.tail.text));
  expect(Buffer.byteLength(JSON.stringify([...prior,result.hint,result.tail,next]))).toBeLessThanOrEqual(520);
  expect(fitContinuationSuffix(text,10,prior,next)).toBeNull();
});
