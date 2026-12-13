import {describe,expect,it} from "vitest";
import {selectLocalMissionSteps as select} from "../../src/server/missions/plan-graph.js";
const view=(rows:Array<[string,...string[]]>)=>({schemaVersion:1,steps:rows.map(([key,...dependsOn])=>({key,kind:"DETERMINISTIC",dependsOn}))});
describe("F04 local mission graph",()=>{
  it("only selects runnable steps, including after a serialized checkpoint",()=>{
    const graph=view([["verify","build","read"],["build","read"],["read"],["status"]]);
    expect(select(graph,[])).toEqual({kind:"READY",nextKeys:["read","status"]});
    expect(select(graph,JSON.parse(JSON.stringify(["read","status"])))).toEqual({kind:"READY",nextKeys:["build"]});
    expect(select(graph,["read","build","status"])).toEqual({kind:"READY",nextKeys:["verify"]});
    expect(select(graph,["read","build","status","verify"])).toEqual({kind:"COMPLETE"});
  });
  it("rejects dangling refs, duplicate keys, hidden cycles, and fake checkpoints",()=>{
    expect(select(view([["root"],["a","b"],["b","a"]]),[])).toMatchObject({reason:"DEPENDENCY_CYCLE"});
    expect(select(view([["root"],["done","absent"]]),[])).toMatchObject({reason:"INVALID_DEPENDENCY"});
    expect(select(view([["same"],["same"]]),[])).toMatchObject({reason:"DUPLICATE_STEP"});
    expect(select(view([["a"],["b","a"]]),["b"])).toMatchObject({reason:"INVALID_CHECKPOINT"});
    expect(select(view([["a"]]),["a","a"])).toMatchObject({reason:"INVALID_CHECKPOINT"});
    expect(select({schemaVersion:1,steps:[{key:"a",kind:"NETWORK",dependsOn:[]}]},[])).toMatchObject({reason:"INVALID_PLAN"});
  });
  it("does not assume twenty steps is a completion limit",()=>{
    const rows=Array.from({length:128},(_,i):[string,...string[]]=>i?["s"+i,"s"+(i-1)]:["s0"]);
    expect(select(view(rows),rows.slice(0,100).map(row=>row[0]))).toEqual({kind:"READY",nextKeys:["s100"]});
  });
});
