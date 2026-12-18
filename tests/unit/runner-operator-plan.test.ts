import {describe,expect,it} from "vitest";
import {prepareRunnerOperatorPlan,readRunnerOperatorTarget} from "../../src/server/coding/operator-plan.js";
const id="11111111-1111-4111-8111-111111111111";
const env={AION_RUNNER_OPERATOR_PLAN_ENABLED:"1",AION_RUNNER_OPERATOR_PROJECT_ID:id,
  AION_RUNNER_OPERATOR_REPO:"owner/pilot",AION_RUNNER_OPERATOR_MODEL:"claude-sonnet-4"};
const target=readRunnerOperatorTarget(env)!;
const input={operation:id,branch:"aion-pilot/test",baseSha:"f".repeat(40),
  files:["src/page.ts"],prompt:"Clarify the title.",referenceCredits:1};
describe("owner Runner plan export",()=>{
  it("fails closed without an explicitly bound site, repo and model",()=>{
    expect(readRunnerOperatorTarget({})).toBeNull();
    expect(readRunnerOperatorTarget({...env,AION_RUNNER_OPERATOR_PROJECT_ID:"site-name"})).toBeNull();
    expect(readRunnerOperatorTarget({...env,AION_RUNNER_OPERATOR_REPO:"https://github.com/owner/pilot"})).toBeNull();
    expect(readRunnerOperatorTarget({...env,AION_RUNNER_OPERATOR_MODEL:"some-other-model"})).toBeNull();
  });
  it("emits the CLI plan shape and keeps repeat exports byte-stable",()=>{
    const expected={operation:id,project:id,branch:input.branch,model:"claude-sonnet-4",prompt:input.prompt,
      referenceCredits:1,evidence:{repo:"owner/pilot",baseSha:input.baseSha,files:input.files}};
    expect(prepareRunnerOperatorPlan(target,input)).toEqual(expected);
    expect(prepareRunnerOperatorPlan(target,input)).toEqual(expected);
  });
  it("offers Opus only when pinned by the operator, without changing the default",()=>{
    const opus={...input,worker:"opus"};
    expect(prepareRunnerOperatorPlan(target,opus)).toBeNull();
    const bad=readRunnerOperatorTarget({...env,AION_RUNNER_OPERATOR_OPUS_MODEL:"claude-opus-5"})!;
    expect(prepareRunnerOperatorPlan(bad,opus)).toBeNull();
    expect(prepareRunnerOperatorPlan(bad,input)?.model).toBe("claude-sonnet-4");
    const enabled=readRunnerOperatorTarget({...env,AION_RUNNER_OPERATOR_OPUS_MODEL:"claude-opus-5-5"})!;
    const result=prepareRunnerOperatorPlan(enabled,opus);
    expect(result).toMatchObject({operation:id,model:"claude-opus-5-5",evidence:{repo:"owner/pilot",baseSha:input.baseSha}});
    expect(prepareRunnerOperatorPlan(enabled,opus)).toEqual(result);
    expect(prepareRunnerOperatorPlan(enabled,{...input,worker:"sonnet"})?.model).toBe("claude-sonnet-4");
    expect(prepareRunnerOperatorPlan(enabled,{...input,worker:"claude-opus-5-5"})).toBeNull();
  });
  it("rejects client-selected credentials, destinations and unsafe branch or paths",()=>{
    for(const change of [{project:id},{apiKey:"synthetic"},{model:"custom"},{branch:"main"},
      {files:["src/../private"]},{files:[".git/config"]},{files:["a","a"]},{baseSha:"abcdef"}]){
      expect(prepareRunnerOperatorPlan(target,{...input,...change})).toBeNull();
    }
  });
});
