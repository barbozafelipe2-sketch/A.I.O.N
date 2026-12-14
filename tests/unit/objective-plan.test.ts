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

// Granular coverage merged from the items 3+4 audit (finding M2): of the
// auditor's 20 tests, 9 duplicated behaviors already covered above and were
// dropped; the 11 below test behaviors the combined tests do not reach.
const mkStep=(key:string,extra:object={})=>({key,kind:"TOOL",dependsOn:[],...extra});
const mkPlan=(steps:object[])=>({schemaVersion:1,steps});

describe("validateObjectivePlan (granular, audit M2)",()=>{
  it("rejects duplicated dependency entries as INVALID_DEPENDENCY",()=>{
    expect(validateObjectivePlan(mkPlan([mkStep("a"),mkStep("b",{dependsOn:["a","a"]})])))
      .toEqual({kind:"INVALID",reason:"INVALID_DEPENDENCY"});
  });
  it("rejects self-dependency as INVALID_DEPENDENCY",()=>{
    expect(validateObjectivePlan(mkPlan([mkStep("a",{dependsOn:["a"]})])))
      .toEqual({kind:"INVALID",reason:"INVALID_DEPENDENCY"});
  });
  it("rejects a non-canonical deadline as INVALID_PLAN",()=>{
    expect(validateObjectivePlan(mkPlan([mkStep("a",{deadlineAt:"2026-01-01"})])))
      .toEqual({kind:"INVALID",reason:"INVALID_PLAN"});
    expect(validateObjectivePlan(mkPlan([mkStep("a",{deadlineAt:"2026-01-01T00:00:00Z"})])))
      .toEqual({kind:"INVALID",reason:"INVALID_PLAN"});
  });
  it("rejects out-of-range priority as INVALID_PLAN",()=>{
    expect(validateObjectivePlan(mkPlan([mkStep("a",{priority:9})]))).toEqual({kind:"INVALID",reason:"INVALID_PLAN"});
  });
});

describe("selectObjectiveSteps (granular, audit M2)",()=>{
  it("orders by priority desc, deadline asc, no-deadline last, declaration order",()=>{
    const p=mkPlan([
      mkStep("low",{priority:1}),
      mkStep("late",{priority:5,deadlineAt:"2026-02-01T00:00:00.000Z"}),
      mkStep("early",{priority:5,deadlineAt:"2026-01-01T00:00:00.000Z"}),
      mkStep("nodead",{priority:5}),
      mkStep("mid",{priority:3}),
    ]);
    expect(selectObjectiveSteps(p,[])).toEqual({kind:"READY",nextKeys:["early","late","nodead","mid","low"]});
  });
  it("rejects an unknown completed key as INVALID_CHECKPOINT",()=>{
    expect(selectObjectiveSteps(mkPlan([mkStep("a")]),["ghost"])).toEqual({kind:"INVALID",reason:"INVALID_CHECKPOINT"});
  });
  it("rejects duplicated completed keys as INVALID_CHECKPOINT",()=>{
    expect(selectObjectiveSteps(mkPlan([mkStep("a"),mkStep("b")]),["a","a"])).toEqual({kind:"INVALID",reason:"INVALID_CHECKPOINT"});
  });
});

describe("buildReplan (granular, audit M2)",()=>{
  const prev=mkPlan([
    mkStep("research",{kind:"COGNITIVE",priority:2}),
    mkStep("draft",{kind:"COGNITIVE",dependsOn:["research"],priority:5}),
    mkStep("verify",{kind:"VERIFY",dependsOn:["draft"]}),
  ]);
  it("treats an identical restatement of a completed step as a no-op",()=>{
    const r=buildReplan(prev,["research"],mkPlan([
      mkStep("research",{kind:"COGNITIVE",priority:2}),mkStep("draft2",{dependsOn:["research"]}),
    ]));
    expect(r.kind).toBe("READY");
    if(r.kind==="READY")expect(r.plan.steps.map(s=>s.key)).toEqual(["research","draft2"]);
  });
  it("rejects a merged cycle as DEPENDENCY_CYCLE",()=>{
    const r=buildReplan(prev,["research"],mkPlan([
      mkStep("x",{dependsOn:["y"]}),mkStep("y",{dependsOn:["x"]}),
    ]));
    expect(r).toEqual({kind:"INVALID",reason:"DEPENDENCY_CYCLE"});
  });
  it("rejects a non-closed completed set as INVALID_CHECKPOINT",()=>{
    expect(buildReplan(prev,["draft"],mkPlan([mkStep("z")]))).toEqual({kind:"INVALID",reason:"INVALID_CHECKPOINT"});
  });
  it("rejects a replacement step depending on a superseded step as INVALID_DEPENDENCY",()=>{
    const r=buildReplan(prev,["research"],mkPlan([mkStep("draft2",{dependsOn:["draft"]})]));
    expect(r).toEqual({kind:"INVALID",reason:"INVALID_DEPENDENCY"});
  });
});
