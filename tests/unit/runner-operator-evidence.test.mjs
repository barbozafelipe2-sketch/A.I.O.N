import {Buffer} from "node:buffer";
import {describe,expect,it} from "vitest";
import {operatorTaskState,verifyOperatorBase,verifyOperatorResult} from "../../scripts/agent-runner-evidence.mjs";

const a="a".repeat(40),b="b".repeat(40),c="c".repeat(40);
const project="11111111-1111-4111-8111-111111111111",taskId="runner-1";
const plan={project,branch:"aion-pilot/fix",evidence:{repo:"owner/repo",baseSha:a,files:["src/a.js"]}};
const task={id:taskId,site_id:project,branch:plan.branch,state:"done",result_branch:"agent/fix",sha:c};
function git({first="src/a.js\0",head=c,secondHead=head,history=b+" "+a+"\n"+c+" "+b+"\n",start=a}={}){
  let refs=0;
  return args=>{
    if(args[0]==="config")return "https://github.com/owner/repo.git\n";
    if(args[0]==="ls-remote"){
      const ref=args.at(-1),sha=ref.endsWith(plan.branch)?start:++refs===1?head:secondHead;
      return sha+"\t"+ref+"\n";
    }
    if(args[0]==="rev-list")return history;
    if(args.includes("--name-only"))return args.includes(a)?first:"src/a.js\0";
    if(args.includes("--binary"))return Buffer.from("some diff");
    throw Error("unexpected command "+args[0]);
  };
}
const verify=(g,t=task)=>verifyOperatorResult({plan,task:t,taskId,git:g});
describe("documented Netlify Runner evidence",()=>{
  it("reads state, rejects legacy status alone, and binds the approved project and base",()=>{
    expect(operatorTaskState(task,taskId,plan)).toBe("done");
    expect(()=>operatorTaskState({...task,state:undefined,status:"done"},taskId,plan)).toThrow("TASK_ID_OR_STATE_INVALID");
    expect(()=>operatorTaskState({...task,site_id:"other"},taskId,plan)).toThrow("TASK_PROJECT_MISMATCH");
    expect(()=>operatorTaskState({...task,branch:"other"},taskId,plan)).toThrow("TASK_BASE_BRANCH_MISMATCH");
  });
  it("rejects a base branch that changed after approval",()=>{
    expect(()=>verifyOperatorBase(plan,git({start:b}))).toThrow("APPROVED_BASE_MOVED");
  });
  it("verifies only Git scope, with an immutable receipt and no test or cost claim",()=>{
    const result=verify(git());
    expect(result).toMatchObject({sha:c,baseSha:a,files:["src/a.js"],checks:"NOT_RUN",review:"PENDING",cost:"NOT_SETTLED"});
    expect(result.evidenceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result).not.toHaveProperty("diff");
  });
  it("rejects an out-of-scope edit in an intermediate commit",()=>{
    expect(()=>verify(git({first:"private.txt\0"}))).toThrow("RUNNER_FILE_OUT_OF_SCOPE");
  });
  it("rejects merges, remote movement, mismatched SHA and unfinished work",()=>{
    expect(()=>verify(git({history:b+" "+a+" "+c+"\n"}))).toThrow("RUNNER_HISTORY_NOT_LINEAR");
    expect(()=>verify(git({secondHead:b}))).toThrow("RUNNER_HEAD_MOVED");
    expect(()=>verify(git({head:b}))).toThrow("RUNNER_HEAD_MISMATCH");
    expect(()=>verify(git(),{...task,state:"running"})).toThrow("TASK_NOT_DONE");
  });
});
