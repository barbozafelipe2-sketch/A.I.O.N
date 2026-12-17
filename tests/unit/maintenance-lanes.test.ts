import {describe,expect,it} from "vitest";
import {runMaintenanceLanes,type MaintenanceLane} from "../../src/server/queue/maintenance-lanes.js";

const lane=(id:MaintenanceLane["id"],run:MaintenanceLane["run"]):MaintenanceLane=>({id,run});
const bucket=15*60_000;

describe("maintenance lane rotation and isolation",()=>{
  it("runs every lane once and rotates the starting lane every 15 minutes",async()=>{
    const order:string[]=[];
    const lanes=[
      lane("ROUTINES",async()=>{order.push("ROUTINES");}),
      lane("BRIEFING",async()=>{order.push("BRIEFING");}),
      lane("OBJECTIVES",async()=>{order.push("OBJECTIVES");}),
    ];
    await runMaintenanceLanes(lanes,bucket*7);
    expect(order).toEqual(["BRIEFING","OBJECTIVES","ROUTINES"]);
    order.length=0;
    await runMaintenanceLanes(lanes,bucket*8);
    expect(order).toEqual(["OBJECTIVES","ROUTINES","BRIEFING"]);
    order.length=0;
    await runMaintenanceLanes(lanes,bucket*9);
    expect(order).toEqual(["ROUTINES","BRIEFING","OBJECTIVES"]);
  });
  it("keeps later lanes running after a failure and names only the failed lanes",async()=>{
    const order:string[]=[];
    const lanes=[
      lane("ROUTINES",async()=>{order.push("ROUTINES");throw Error("boom");}),
      lane("BRIEFING",async()=>{order.push("BRIEFING");}),
    ];
    await expect(runMaintenanceLanes(lanes,0)).rejects.toThrow("AION_MAINTENANCE_PARTIAL:ROUTINES");
    expect(order).toEqual(["ROUTINES","BRIEFING"]);
  });
  it("aggregates every failed lane in execution order",async()=>{
    const lanes=[
      lane("ROUTINES",async()=>{throw Error("a");}),
      lane("BRIEFING",async()=>{throw Error("b");}),
    ];
    await expect(runMaintenanceLanes(lanes,0)).rejects.toThrow("AION_MAINTENANCE_PARTIAL:ROUTINES,BRIEFING");
  });
  it("defers the next lane once the shared deadline leaves too little admission time",async()=>{
    let now=0;
    const visited:string[]=[];
    const lanes=[
      lane("ROUTINES",async({canStart})=>{expect(canStart()).toBe(true);visited.push("ROUTINES");now=12_000;expect(canStart()).toBe(false);}),
      lane("BRIEFING",async()=>{visited.push("BRIEFING");}),
    ];
    await expect(runMaintenanceLanes(lanes,0,()=>now,0)).resolves.toEqual(["BRIEFING"]);
    expect(visited).toEqual(["ROUTINES"]);
  });
  it("records deferrals before throwing a partial sweep failure",async()=>{
    let now=0;
    const deferred:MaintenanceLane["id"][]=[];
    const lanes=[
      lane("ROUTINES",async()=>{now=12_000;throw Error("fixture failure");}),
      lane("BRIEFING",async()=>{throw Error("should not have started");}),
    ];
    await expect(runMaintenanceLanes(lanes,0,()=>now,0,id=>deferred.push(id)))
      .rejects.toThrow("AION_MAINTENANCE_PARTIAL:ROUTINES");
    expect(deferred).toEqual(["BRIEFING"]);
  });
  it("does nothing without lanes",async()=>{
    await expect(runMaintenanceLanes([],Date.now())).resolves.toEqual([]);
  });
});
