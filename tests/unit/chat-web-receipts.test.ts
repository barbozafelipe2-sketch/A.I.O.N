import {describe,expect,it} from "vitest";
import {watchWebReceipts} from "../../src/features/chat/web-receipts.js";

describe("pending web receipts",()=>{
  it("pauses offline, backs off after errors and stops after eight reads",async()=>{
    let reads=0,visible=false;
    const timers:Array<()=>void>=[];
    const delays:number[]=[];
    const stop=watchWebReceipts(async()=>{reads++;throw Error("offline");},()=>visible,
      (run,delay)=>{timers.push(run);delays.push(delay);return ()=>{};});
    timers.shift()!();
    expect(reads).toBe(0);
    visible=true;
    for(let i=0;i<8;i++){timers.shift()!();await Promise.resolve();}
    expect(reads).toBe(8);
    expect(delays).toEqual([3000,3000,6000,12000,24000,30000,30000,30000,30000]);
    expect(timers.length).toBe(0);
    stop();
  });
  it("does not rearm after cleanup during a read",async()=>{
    const timers:Array<()=>void>=[];
    const stop=watchWebReceipts(async()=>{},()=>true,run=>{timers.push(run);return ()=>{};});
    timers.shift()!();
    stop();
    await Promise.resolve();
    expect(timers.length).toBe(0);
  });
});
