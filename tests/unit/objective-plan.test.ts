import {describe,expect,it} from "vitest";
import {validateObjectivePlan,selectObjectiveSteps,buildReplan} from "../../src/server/missions/objective-plan.js";

const plan={schemaVersion:1,steps:[
  {key:"research",kind:"COGNITIVE",dependsOn:[],priority:2},
  {key:"draft",kind:"COGNITIVE",dependsOn:["research"],priority:5,deadlineAt:"2027-01-10T00:00:00.000Z"},
  {key:"verify",kind:"VERIFY",dependsOn:["draft"]},
  {key:"publish",kind:"TOOL",dependsOn:["verify"],priority:1},
]} as const;

describe("objective plans (F04)",()=>{
  it("validates a plan with dependencies, deadlines and priorities",()=>{
    expect(validateObjectivePlan(plan).kind).toBe("VALID");
  });
  it("rejects cycles, duplicates and unknown dependencies",()=>{
    expect(validateObjectivePlan({schemaVersion:1,steps:[
      {key:"a",kind:"TOOL",dependsOn:["b"]},{key:"b",kind:"TOOL",dependsOn:["a"]}]})).toMatchObject({kind:"INVALID",reason:"DEPENDENCY_CYCLE"});
    expect(validateObjectivePlan({schemaVersion:1,steps:[
      {key:"a",kind:"TOOL",dependsOn:[]},{key:"a",kind:"TOOL",dependsOn:[]}]})).toMatchObject({kind:"INVALID",reason:"DUPLICATE_STEP"});
    expect(validateObjectivePlan({schemaVersion:1,steps:[
      {key:"a",kind:"TOOL",dependsOn:["ghost"]}]})).toMatchObject({kind:"INVALID",reason:"INVALID_DEPENDENCY"});
  });
  it("selects ready steps by priority, then deadline, then declaration order",()=>{
    const multi={schemaVersion:1,steps:[
      {key:"low",kind:"TOOL",dependsOn:[],priority:1},
      {key:"late-high",kind:"TOOL",dependsOn:[],priority:5,deadlineAt:"2027-02-01T00:00:00.000Z"},
      {key:"early-high",kind:"TOOL",dependsOn:[],priority:5,deadlineAt:"2027-01-01T00:00:00.000Z"},
      {key:"blocked",kind:"TOOL",dependsOn:["low"],priority:5},
    ]};
    expect(selectObjectiveSteps(multi,[])).toEqual({kind:"READY",nextKeys:["early-high","late-high","low"]});
    expect(selectObjectiveSteps(plan,["research"])).toEqual({kind:"READY",nextKeys:["draft"]});
    expect(selectObjectiveSteps(plan,["research","draft","verify","publish"])).toEqual({kind:"COMPLETE"});
  });
  it("rejects a checkpoint that is not dependency-closed",()=>{
    expect(selectObjectiveSteps(plan,["draft"])).toMatchObject({kind:"INVALID",reason:"INVALID_CHECKPOINT"});
  });
  it("replan carries completed steps verbatim and supersedes the rest",()=>{
    const result=buildReplan(plan,["research"],{schemaVersion:1,steps:[
      {key:"draft2",kind:"COGNITIVE",dependsOn:["research"],priority:4},
      {key:"verify",kind:"VERIFY",dependsOn:["draft2"]},
    ]});
    expect(result.kind).toBe("READY");
    if(result.kind!=="READY")return;
    expect(result.carriedKeys).toEqual(["research"]);
    expect(result.supersededKeys).toEqual(["draft","verify","publish"]);
    expect(result.plan.steps.map(s=>s.key)).toEqual(["research","draft2","verify"]);
    expect(selectObjectiveSteps(result.plan,["research"])).toEqual({kind:"READY",nextKeys:["draft2"]});
  });
  it("replan refuses to redefine a completed step (no repeated actions)",()=>{
    const result=buildReplan(plan,["research"],{schemaVersion:1,steps:[
      {key:"research",kind:"TOOL",dependsOn:[]},
      {key:"next",kind:"TOOL",dependsOn:["research"]},
    ]});
    expect(result).toMatchObject({kind:"INVALID",reason:"COMPLETED_STEP_REDEFINED"});
  });
});
