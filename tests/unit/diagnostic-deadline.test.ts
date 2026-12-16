import {describe,expect,it} from "vitest";
import {diagnosticDeadline} from "../../src/features/chat/diagnostic-deadline.js";
describe("read-only diagnostics deadline",()=>{
  it("publishes a fast probe independently despite an uncooperative endpoint",async()=>{
    const session=new AbortController(), order:string[]=[];
    let signal:AbortSignal|undefined;
    const slow=diagnosticDeadline(s=>{signal=s;return new Promise(()=>{});},session.signal,20)
      .catch(error=>order.push(error.message));
    const fast=diagnosticDeadline(async()=>"service",session.signal,100);
    expect(await fast).toBe("service");expect(order).toEqual([]);
    await slow;
    expect(order).toEqual(["DIAGNOSTIC_TIMEOUT"]);expect(signal?.aborted).toBe(true);
  });
  it("cancels a hanging probe on close and ignores a late result",async()=>{
    const session=new AbortController();
    let done:((value:string)=>void)|undefined;
    const probe=diagnosticDeadline(()=>new Promise<string>(resolve=>{done=resolve;}),session.signal,100);
    await Promise.resolve();
    const failure=expect(probe).rejects.toThrow("DIAGNOSTIC_CANCELLED");
    session.abort();done?.("stale");await failure;
  });
});
