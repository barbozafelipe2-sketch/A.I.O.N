import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";

const oid=/^[0-9a-f]{40}$/;
const site=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const repoId=/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const branch=/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/;
const allowedState=new Set(["new","running","done","error","cancelled","archived"]);
const sha256=value=>createHash("sha256").update(value).digest("hex");

function validBranch(value){
  return typeof value==="string"&&branch.test(value)&&!value.includes("..")&&
    value.split("/").every(part=>part&&!part.startsWith(".")&&!part.endsWith(".")&&!part.endsWith(".lock"));
}
export function operatorTaskState(task,taskId,plan){
  if(!task||task.id!==taskId||!allowedState.has(task.state))throw Error("TASK_ID_OR_STATE_INVALID");
  if(site.test(plan.project)&&task.site_id!==plan.project)throw Error("TASK_PROJECT_MISMATCH");
  if(task.branch!==plan.branch)throw Error("TASK_BASE_BRANCH_MISMATCH");
  return task.state;
}
function remoteRef(repo,name,git){
  if(!repoId.test(repo)||!validBranch(name))throw Error("INVALID_REMOTE_REF");
  const ref="refs/heads/"+name;
  const result=git(["ls-remote","--exit-code","--refs","https://github.com/"+repo+".git",ref]);
  const rows=result.trim().split("\n");
  const [sha,actual,...rest]=rows[0].split("\t");
  if(rows.length!==1||actual!==ref||rest.length||!oid.test(sha))throw Error("REMOTE_REF_NOT_CONFIRMED");
  return sha;
}
function gitIn(directory,args){
  const outputBytes=args[0]==="diff"&&args.includes("--binary");
  return execFileSync("git",["--no-replace-objects","-c","core.hooksPath=/dev/null",...args],{
    cwd:directory,encoding:outputBytes?undefined:"utf8",timeout:20000,maxBuffer:2*1024*1024,
    stdio:["ignore","pipe","ignore"],env:{...process.env,GIT_NO_REPLACE_OBJECTS:"1",GIT_TERMINAL_PROMPT:"0"},
  });
}
export function verifyOperatorBase(plan,git=args=>gitIn(undefined,args)){
  if(!plan.evidence||!site.test(plan.project))throw Error("IMMUTABLE_RELEASE_SCOPE_REQUIRED");
  if(!oid.test(plan.evidence.baseSha)||remoteRef(plan.evidence.repo,plan.branch,git)!==plan.evidence.baseSha)
    throw Error("APPROVED_BASE_MOVED");
}
function localOrigin(repo,git){
  const origin=git(["config","--local","--get","remote.origin.url"]).trim();
  if(!["https://github.com/"+repo+".git","https://github.com/"+repo,"git@github.com:"+repo+".git","git@github.com:"+repo].includes(origin))
    throw Error("REVIEW_REPOSITORY_MISMATCH");
}
export function verifyOperatorResult({plan,task,taskId,directory,git=args=>gitIn(directory,args)}){
  if(!plan.evidence||!site.test(plan.project))throw Error("IMMUTABLE_RELEASE_SCOPE_REQUIRED");
  if(operatorTaskState(task,taskId,plan)!=="done")throw Error("TASK_NOT_DONE");
  const {repo,baseSha,files}=plan.evidence;
  const resultBranch=task.result_branch,sha=task.sha;
  if(!oid.test(baseSha)||!oid.test(sha)||sha===baseSha||!validBranch(resultBranch)||
    [plan.branch,"main","master","production","develop"].includes(resultBranch.toLowerCase())||resultBranch===plan.branch)
    throw Error("RUNNER_RESULT_NOT_VERIFIABLE");
  const allowed=new Set(files);
  if(!allowed.size||allowed.size!==files.length)throw Error("INVALID_FILE_SCOPE");
  localOrigin(repo,git);
  if(remoteRef(repo,resultBranch,git)!==sha)throw Error("RUNNER_HEAD_MISMATCH");
  // No checkout, hooks or execution of generated code. Verify the local immutable
  // Git objects against the live GitHub ref and inspect each commit, not just net changes.
  const raw=git(["rev-list","--parents","--reverse","--max-count=33",baseSha+".."+sha,"--"]);
  const chain=raw.trim().split("\n");
  if(!raw.trim()||chain.length>32)throw Error("RUNNER_HISTORY_NOT_VERIFIABLE");
  const changed=new Set();
  let parent=baseSha;
  for(const line of chain){
    const [commit,previous,...extra]=line.split(" ");
    if(!oid.test(commit)||previous!==parent||extra.length)throw Error("RUNNER_HISTORY_NOT_LINEAR");
    const output=git(["diff","--no-ext-diff","--no-textconv","--no-renames","--no-relative","--ignore-submodules=none","--name-only","-z",parent,commit,"--"]);
    if(output&&!output.endsWith("\0"))throw Error("GIT_PATH_EVIDENCE_INVALID");
    for(const path of output.split("\0").slice(0,-1)){
      if(!allowed.has(path))throw Error("RUNNER_FILE_OUT_OF_SCOPE");
      changed.add(path);
    }
    parent=commit;
  }
  if(parent!==sha||!changed.size)throw Error("RUNNER_NO_VERIFIABLE_CHANGES");
  const patch=git(["diff","--no-ext-diff","--no-textconv","--no-renames","--no-relative","--ignore-submodules=none","--binary",baseSha,sha,"--"]);
  if(!(Buffer.isBuffer(patch)?patch.length:patch.trim().length))throw Error("RUNNER_NO_VERIFIABLE_CHANGES");
  if(remoteRef(repo,resultBranch,git)!==sha)throw Error("RUNNER_HEAD_MOVED");
  const evidence={status:"GIT_SCOPE_VERIFIED",source:"NETLIFY_CLI_AND_GITHUB_REF",taskId,project:plan.project,
    repo,baseBranch:plan.branch,baseSha,resultBranch,sha,files:[...changed].sort(),diffSha256:sha256(patch),
    checks:"NOT_RUN",review:"PENDING",cost:"NOT_SETTLED"};
  return {...evidence,evidenceSha256:sha256(JSON.stringify(evidence))};
}
