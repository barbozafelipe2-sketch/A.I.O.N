import {describe,expect,it} from "vitest";
import {evaluateLocalCondition,type ConditionPolicy} from "../../src/server/routines/local-condition-policy.js";
const eq={operator:"EQ",valueKind:"boolean",value:true} as const;
const v=(value:boolean|number|string,sourceVersion:number)=>({kind:"VERIFIED",value,sourceVersion} as const);
describe("local condition policy",()=>{
  it("establishes a true baseline without firing unless explicitly permitted",()=>{
    expect(evaluateLocalCondition(eq,null,v(true,1))).toMatchObject({status:"BASELINE",emission:null});
    expect(evaluateLocalCondition({...eq,baseline:"FIRE_IF_TRUE"},null,v(true,1))).toMatchObject({status:"TRANSITION",emission:1});
  });
  it("fires on false to true, not on repeated true, and resumes the same sequence after reload",()=>{
    const base=evaluateLocalCondition(eq,null,v(false,1));
    const first=evaluateLocalCondition(eq,base.state,v(true,2));
    expect(first.emission).toBe(1);
    const restored=JSON.parse(JSON.stringify(first.state));
    expect(evaluateLocalCondition(eq,restored,v(true,2)).status).toBe("DUPLICATE");
    const still=evaluateLocalCondition(eq,restored,v(true,3));
    expect(still.emission).toBeNull();
    const reset=evaluateLocalCondition(eq,still.state,v(false,4));
    expect(evaluateLocalCondition(eq,reset.state,v(true,5)).emission).toBe(2);
  });
  it("keeps last verified evidence on unknown, ill-typed, stale, or contradictory readings",()=>{
    const {state}=evaluateLocalCondition(eq,null,v(false,7));
    for(const sample of [{kind:"UNKNOWN"} as const,v("true",8),v(true,7),v(true,6)]){
      const x=evaluateLocalCondition(eq,state,sample);
      expect(x.state).toBe(state);expect(x.emission).toBeNull();
    }
    expect(evaluateLocalCondition(eq,state,v(true,8)).emission).toBe(1);
  });
  it("treats value changes separately from explicitly authorized version-only changes",()=>{
    const changed={operator:"CHANGED",valueKind:"string"} as const;
    const a=evaluateLocalCondition(changed,null,v("draft",1));
    expect(a.emission).toBeNull();
    expect(evaluateLocalCondition(changed,a.state,v("draft",2)).emission).toBeNull();
    const b=evaluateLocalCondition(changed,a.state,v("ready",2));
    expect(b.emission).toBe(1);
    expect(evaluateLocalCondition({...changed,changePolicy:"VALUE_OR_VERSION"},b.state,v("ready",3)).emission).toBe(2);
  });
  it.each([["NE",8],["GT",8],["GTE",7],["LT",6],["LTE",7]] as const)("does not coerce the %s operator", (operator,n)=>{
    const p:ConditionPolicy={operator,valueKind:"number",value:7,baseline:"FIRE_IF_TRUE"};
    expect(evaluateLocalCondition(p,null,v(n,1)).emission).toBe(1);
    expect(evaluateLocalCondition(p,null,v(String(n),1)).emission).toBeNull();
  });
  it("rejects nonallowlisted predicates, incompatible kinds, nonfinite values and exhausted sequences",()=>{
    expect(()=>evaluateLocalCondition({...eq,operator:"SCRIPT" as "EQ"},null,v(true,1))).toThrow("INVALID_LOCAL_CONDITION_POLICY");
    expect(()=>evaluateLocalCondition({...eq,operator:"GT"},null,v(true,1))).toThrow("INVALID_LOCAL_CONDITION_POLICY");
    expect(()=>evaluateLocalCondition({operator:"EQ",valueKind:"number",value:Infinity},null,v(2,1))).toThrow("INVALID_LOCAL_CONDITION_POLICY");
    expect(()=>evaluateLocalCondition(eq,{value:false,sourceVersion:1,matched:false,transitionSeq:Number.MAX_SAFE_INTEGER},v(true,2)))
      .toThrow("LOCAL_CONDITION_SEQUENCE_EXHAUSTED");
  });
});
