// A.I.O.N. — private Netlify Agent Runner worker.
//
// Standalone Node process for a PRIVATE host. It is never a Netlify
// Function, never imported by the app, and never runs anywhere the
// official Netlify CLI is not installed and authenticated: the CLI is
// the only provider surface this worker uses, and only through fixed
// argv calls (agents:create / agents:show / agents:stop), with no
// shell, no undocumented endpoint, no merge and no deploy/publish.
//
// Scope is closed: one operation (code_review), one authorized
// repository, the job's allowed files only. Before any create, the
// worker records a durable dispatch intent; after the CLI answers, it
// persists and returns the real job ID immediately (it never waits
// for a pull request). An intent without a job ID is an uncertain
// dispatch: it is reported as such and create is never retried for
// that operation. Cost is reported only from operator-deposited,
// verifiable billing evidence; otherwise it stays PENDING — never
// zero, and neither an estimate nor a timeout is a provider spending cap.
// The application may record an accounting reservation without a local cap.
//
// Integration contract: docs/core-runner-worker-contract.md.

import { execFile } from "node:child_process";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, fsyncSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

// ---------------------------------------------------------------- config

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const jobIdRe = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/;
const repoRe = /^[\w.-]+\/[\w.-]+$/;
const branchRe = /^aion\/[a-z0-9-]{1,64}$/;
const shaRe = /^[a-f0-9]{40}$/;
const fileRe = /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/;
const modelRe = /^(?:claude-[a-z0-9.-]*(?:sonnet|opus)[a-z0-9.-]*|gpt-[0-9][a-z0-9.-]*)$/;
function agentForModel(model) {
  if (typeof model !== "string" || model.length > 100 || !modelRe.test(model)) throw Error("WORKER_CONFIG_MODEL");
  return model.startsWith("gpt-") ? "codex" : "claude";
}
const providerStates = new Set(["new", "running", "done", "error", "cancelled", "archived"]);

function configFromEnv(env) {
  const fail = (name) => { throw Error("WORKER_CONFIG_" + name); };
  const url = env.AION_WORKER_BIND_URL; // informational only; bind uses host/port below
  const host = env.AION_WORKER_HOST || "127.0.0.1";
  const port = Number(env.AION_WORKER_PORT || env.PORT || "8791");
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail("PORT");
  const secret = env.AION_WORKER_SHARED_SECRET || "";
  if (secret.length < 32) fail("SHARED_SECRET");
  const project = env.AION_RUNNER_PROJECT_ID || "";
  if (!uuid.test(project)) fail("PROJECT_ID");
  const model = env.AION_RUNNER_MODEL || "";
  agentForModel(model);
  const extra=[env.AION_RUNNER_SONNET_MODEL,env.AION_RUNNER_OPUS_MODEL];
  if(extra.some((value,index)=>value!==undefined&&(!modelRe.test(value)||!value.includes(index===0?"sonnet":"opus"))))
    fail("MODEL");
  const additional=extra.filter(value=>value!==undefined);
  for(const value of additional)agentForModel(value);
  const models=new Set([model,...additional]);
  if(["sonnet","opus"].some(kind=>[...models].filter(value=>value.includes(kind)).length>1))fail("MODEL");
  const repository = env.AION_WORKER_REPOSITORY || "";
  if (!repoRe.test(repository) || repository.split("/").some(part => part === "." || part === "..")) fail("REPOSITORY");
  let allowedFiles;
  try { allowedFiles = JSON.parse(env.AION_WORKER_ALLOWED_FILES || ""); } catch { fail("ALLOWED_FILES"); }
  if (!Array.isArray(allowedFiles) || allowedFiles.length < 1 || allowedFiles.length > 48 ||
      !allowedFiles.every((f) => typeof f === "string" && f.length <= 240 && fileRe.test(f))) fail("ALLOWED_FILES");
  const githubReadToken = env.AION_RUNNER_GITHUB_READ_TOKEN || "";
  if (githubReadToken.length < 20 || /\s/.test(githubReadToken)) fail("GITHUB_READ_TOKEN");
  const workflowId = env.AION_WORKER_REQUIRED_WORKFLOW_ID || "";
  if (!/^[1-9][0-9]{0,15}$/.test(workflowId) || !Number.isSafeInteger(Number(workflowId))) fail("REQUIRED_WORKFLOW_ID");
  let requiredJobs;
  try { requiredJobs = JSON.parse(env.AION_WORKER_REQUIRED_JOBS || ""); } catch { fail("REQUIRED_JOBS"); }
  if (!Array.isArray(requiredJobs) || requiredJobs.length < 1 || requiredJobs.length > 20 ||
      new Set(requiredJobs).size !== requiredJobs.length ||
      !requiredJobs.every(name => typeof name === "string" && name.length >= 1 && name.length <= 120 && name.trim() === name))
    fail("REQUIRED_JOBS");
  const dataDir = env.AION_WORKER_DATA_DIR || "";
  if (!dataDir.startsWith("/")) fail("DATA_DIR");
  const cloneDir = env.AION_WORKER_CLONE_DIR || "";
  if (!cloneDir.startsWith("/")) fail("CLONE_DIR");
  return { host, port, secret, project, model, models, repository, allowedFiles: new Set(allowedFiles), dataDir, cloneDir, url, githubReadToken, workflowId: Number(workflowId), requiredJobs };
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// ------------------------------------------------------- durable journal

function fsyncDir(dir) {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function writeDurableNew(path, data) {
  // Exclusive create: fails if the record already exists. This is the
  // single-intent guard — an existing intent is never overwritten.
  const fd = openSync(path, "wx", 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  fsyncDir(join(path, ".."));
}
function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}
function operationDir(cfg, operation) {
  const dir = join(cfg.dataDir, operation);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// ------------------------------------------------------------ fixed argv

function runFixed(command, args, { cwd, timeout, maxBuffer = 4 * 1024 * 1024, binary = false, githubReadToken } = {}) {
  const names=command==="netlify"?["PATH","HOME","USERPROFILE","TMPDIR","TMP","TEMP","NETLIFY_AUTH_TOKEN"]:
    command==="git"?["PATH","HOME","USERPROFILE","TMPDIR","TMP","TEMP","SSH_AUTH_SOCK"]:[];
  const childEnv=Object.fromEntries(names.flatMap(name=>typeof process.env[name]==="string"?[[name,process.env[name]]]:[]));
  if(command==="git"){
    childEnv.GIT_TERMINAL_PROMPT="0";
    childEnv.GIT_NO_REPLACE_OBJECTS="1";
    if(githubReadToken){
      // Scope the read credential to GitHub HTTPS. Never put it in an URL,
      // command argument, local config, log, or the Netlify CLI environment.
      childEnv.GIT_CONFIG_COUNT="3";
      childEnv.GIT_CONFIG_KEY_0="http.https://github.com/.extraHeader";
      childEnv.GIT_CONFIG_VALUE_0="Authorization: Basic "+Buffer.from("x-access-token:"+githubReadToken).toString("base64");
      childEnv.GIT_CONFIG_KEY_1="http.followRedirects";
      childEnv.GIT_CONFIG_VALUE_1="false";
      childEnv.GIT_CONFIG_KEY_2="credential.helper";
      childEnv.GIT_CONFIG_VALUE_2="";
    }
  }
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      cwd, timeout, maxBuffer, shell: false, encoding: binary ? undefined : "utf8",
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    }, (error, stdout, stderr) => {
      if (error) {
        const err = Error(command.toUpperCase() + "_CLI_FAILED");
        err.detail = String(stderr || error.message).slice(0, 500);
        reject(err);
      } else resolve(stdout);
    });
  });
}
const cli = (cfg, args) => runFixed("netlify", args, { timeout: 90000 });
const git = (cfg, args, binary = false) => runFixed("git",
  ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args],
  { cwd: cfg.cloneDir, timeout: 120000, maxBuffer: 16 * 1024 * 1024, binary, githubReadToken:cfg.githubReadToken });

// ------------------------------------------------------- provider (CLI)

function validateTask(cfg, task, jobId) {
  if (!task || task.id !== jobId || !providerStates.has(task.state)) throw Error("TASK_ID_OR_STATE_INVALID");
  if (uuid.test(cfg.project) && task.site_id !== undefined && task.site_id !== cfg.project)
    throw Error("TASK_PROJECT_MISMATCH");
  return task.state;
}

async function cliShow(cfg, jobId) {
  const raw = await cli(cfg, ["agents:show", jobId, "--project", cfg.project, "--json"]);
  let task;
  try { task = JSON.parse(raw); } catch { throw Error("CLI_RESPONSE_INVALID"); }
  validateTask(cfg, task, jobId);
  return { task, raw };
}

// ------------------------------------------------- Git evidence (proof)

const validBranch = (v) => typeof v === "string" && /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/.test(v) &&
  !v.includes("..") && v.split("/").every((p) => p && !p.startsWith(".") && !p.endsWith(".") && !p.endsWith(".lock"));

async function remoteRef(cfg, name) {
  if (!validBranch(name)) throw Error("INVALID_REMOTE_REF");
  const ref = "refs/heads/" + name;
  const out = await git(cfg, ["ls-remote", "--exit-code", "--refs", "https://github.com/" + cfg.repository + ".git", ref]);
  const rows = String(out).trim().split("\n");
  const [sha, actual, ...rest] = rows[0].split("\t");
  if (rows.length !== 1 || actual !== ref || rest.length || !shaRe.test(sha)) throw Error("REMOTE_REF_NOT_CONFIRMED");
  return sha;
}

async function checkCloneOrigin(cfg) {
  const allowed = new Set(["https://github.com/" + cfg.repository + ".git", "https://github.com/" + cfg.repository,
    "git@github.com:" + cfg.repository + ".git", "git@github.com:" + cfg.repository]);
  for(const args of [["config","--local","--get-all","remote.origin.url"],["remote","get-url","--all","origin"]]){
    const output=String(await git(cfg,args)).replace(/\r?\n$/,"");
    if(!allowed.has(output))throw Error("REVIEW_REPOSITORY_MISMATCH");
  }
}

// Verifies the finished change exactly like scripts/agent-runner-evidence.mjs:
// provider-reported head confirmed live on GitHub, linear chain from the
// approved base, every commit's files inside the job scope, non-empty diff.
async function verifyResult(cfg, { branch, baseSha, files, providerSha }) {
  if (!validBranch(branch) || !shaRe.test(baseSha) || !shaRe.test(providerSha)) throw Error("RUNNER_RESULT_NOT_VERIFIABLE");
  await checkCloneOrigin(cfg);
  if (await remoteRef(cfg, branch) !== providerSha) throw Error("RUNNER_HEAD_MISMATCH");
  await git(cfg, ["fetch", "--no-tags", "origin", "+refs/heads/*:refs/aion-worker-heads/*"]);
  const chain = String(await git(cfg, ["rev-list", "--parents", "--reverse", "--max-count=33", baseSha + ".." + providerSha, "--"])).trim().split("\n");
  if (!chain.length || chain.length > 32 || chain[0] === "") throw Error("RUNNER_HISTORY_NOT_VERIFIABLE");
  const allowed = new Set(files);
  const changed = new Set();
  let parent = baseSha;
  for (const line of chain) {
    const [commit, previous, ...extra] = line.split(" ");
    if (!shaRe.test(commit) || previous !== parent || extra.length) throw Error("RUNNER_HISTORY_NOT_LINEAR");
    const out = String(await git(cfg, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative",
      "--ignore-submodules=none", "--name-only", "-z", parent, commit, "--"]));
    if (out && !out.endsWith("\0")) throw Error("GIT_PATH_EVIDENCE_INVALID");
    for (const path of out.split("\0").slice(0, -1)) {
      if (!allowed.has(path)) throw Error("RUNNER_FILE_OUT_OF_SCOPE");
      changed.add(path);
    }
    parent = commit;
  }
  if (parent !== providerSha || !changed.size) throw Error("RUNNER_NO_VERIFIABLE_CHANGES");
  const diff = String(await git(cfg, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative",
    "--ignore-submodules=none", baseSha, providerSha, "--"]));
  if (!diff.trim()) throw Error("RUNNER_NO_VERIFIABLE_CHANGES");
  if (await remoteRef(cfg, branch) !== providerSha) throw Error("RUNNER_HEAD_MOVED");
  return { sha: providerSha, files: [...changed].sort(), diff, diffSha256: sha256(diff), complete: diff.length <= 250000 };
}

// -------------------------------------------------------------- billing

// Cost exists only as operator-deposited billing evidence in the
// operation directory. Anything else is PENDING — never zero.
function readBilling(cfg, operation, jobId) {
  const bill = readJson(join(operationDir(cfg, operation), "billing.json"));
  if (!bill || bill.jobId !== jobId) return null;
  const credits = bill.credits, rate = bill.microusdPerCredit;
  if (typeof credits !== "number" || !Number.isFinite(credits) || credits < 0) return null;
  if (!Number.isSafeInteger(rate) || rate <= 0) return null;
  if (typeof bill.billingReference !== "string" || !bill.billingReference.trim() || bill.billingReference.length > 200) return null;
  if (bill.pullRequest != null && (!Number.isSafeInteger(bill.pullRequest) || bill.pullRequest <= 0)) return null;
  const actualMicrousd = Math.round(credits * rate);
  if (!Number.isSafeInteger(actualMicrousd)) return null;
  return { actualMicrousd, pullRequest: bill.pullRequest ?? null, billingReference: bill.billingReference };
}

function pullRequestFromTask(cfg, task) {
  const direct = task.pull_request ?? task.pullRequest;
  if (Number.isSafeInteger(direct) && direct > 0) return direct;
  for (const key of ["pr_url", "pull_request_url", "url"]) {
    const value = task[key];
    if (typeof value === "string") {
      const match = value.match(new RegExp("^https://github\\.com/" + cfg.repository.replace(/\//g, "\\/") + "/pull/(\\d+)$"));
      if (match) return Number(match[1]);
    }
  }
  return null;
}

// ------------------------------------------------------------ validation

function parseCreate(cfg, body) {
  const fail = () => { throw Error("INVALID_CREATE_REQUEST"); };
  if (!body || typeof body !== "object") fail();
  const { operation, repo, branch, baseSha, objective, files } = body;
  if (typeof operation !== "string" || !uuid.test(operation)) fail();
  if (repo !== cfg.repository) fail();
  if (typeof branch !== "string" || !branchRe.test(branch)) fail();
  if (typeof baseSha !== "string" || !shaRe.test(baseSha)) fail();
  if (typeof objective !== "string" || !objective.trim() || objective.length > 4000 || objective.includes("\0")) fail();
  if (!Array.isArray(files) || files.length < 1 || files.length > 48) fail();
  if (!files.every((f) => typeof f === "string" && f.length <= 240 && fileRe.test(f) && cfg.allowedFiles.has(f))) fail();
  if (new Set(files).size !== files.length) fail();
  return { operation, repo, branch, baseSha, objective, files };
}
function parseJobRef(cfg, body) {
  const fail = () => { throw Error("INVALID_JOB_REQUEST"); };
  if (!body || typeof body !== "object") fail();
  const { operation, jobId } = body;
  if (typeof operation !== "string" || !uuid.test(operation)) fail();
  if (typeof jobId !== "string" || !jobIdRe.test(jobId)) fail();
  const record = readJson(join(operationDir(cfg, operation), "job.json"));
  if (!record || record.jobId !== jobId) throw Error("UNKNOWN_JOB");
  const intent=readJson(join(operationDir(cfg,operation),"intent.json"));
  if(!intent||intent.model!==cfg.model||intent.project!==cfg.project||intent.dispatchDigest!==record.dispatchDigest)
    throw Error("RUNNER_MODEL_MISMATCH");
  return { operation, jobId, record };
}

// -------------------------------------------------------------- handlers

function digestDispatch(job) {
  return sha256(JSON.stringify({operation:job.operation,repo:job.repo,branch:job.branch,
    baseSha:job.baseSha,objective:job.objective,files:job.files}));
}

// Read-only acceptance lookup: never invokes the CLI or creates a journal.
function handleAccepted(cfg, body) {
  const job=parseCreate(cfg,body);
  const dispatchDigest=digestDispatch(job);
  const dir=join(cfg.dataDir,job.operation);
  const intent=readJson(join(dir,"intent.json"));
  const record=readJson(join(dir,"job.json"));
  if((intent&&(intent.operation!==job.operation||intent.dispatchDigest!==dispatchDigest||
      intent.project!==cfg.project||intent.model!==cfg.model))||
    (record&&(!intent||record.operation!==job.operation||record.dispatchDigest!==dispatchDigest||!jobIdRe.test(record.jobId))))
    throw Error("INTENT_CONFLICT");
  return {status:200,body:record?
    {state:"ACCEPTED",operation:job.operation,dispatchDigest,jobId:record.jobId}:
    {state:"PENDING",operation:job.operation,dispatchDigest}};
}

async function handleCreate(cfg, body) {
  const job = parseCreate(cfg, body);
  const dir = operationDir(cfg, job.operation);
  const intentPath = join(dir, "intent.json");
  const dispatchDigest = digestDispatch(job);
  const jobPath = join(dir, "job.json");
  if (existsSync(intentPath)) {
    const accepted = handleAccepted(cfg, body);
    if (accepted.body.state === "ACCEPTED") {
      const existingJob = readJson(jobPath);
      return { status: 200, body: { operation: job.operation, jobId: accepted.body.jobId,
        state: "ACCEPTED", acceptedAt: existingJob.acceptedAt } };
    }
    return { status: 409, body: { operation: job.operation, error: "UNCERTAIN_DISPATCH" } };
  }
  if (existsSync(jobPath)) throw Error("INTENT_CONFLICT");
  await checkCloneOrigin(cfg);
  if (await remoteRef(cfg, job.branch) !== job.baseSha) throw Error("RUNNER_BASE_MISMATCH");
  const prompt = [
    "Work in " + job.repo + " from " + job.branch + " at " + job.baseSha + ". Verify the base before editing.",
    "Only change these files: " + JSON.stringify(job.files),
    "Run relevant checks. Open a pull request against the approved branch. Never merge or deploy.",
    "Objective: " + job.objective,
  ].join("\n");
  fsyncDir(cfg.dataDir);
  writeDurableNew(intentPath, JSON.stringify({operation:job.operation, dispatchDigest,
    project:cfg.project, model:cfg.model, branch:job.branch, baseSha:job.baseSha, files:job.files, repo:job.repo}));
  try {
    const raw = await cli(cfg, ["agents:create", "--agent", agentForModel(cfg.model), "--model", cfg.model,
      "--branch", job.branch, "--prompt", prompt, "--project", cfg.project, "--json"]);
    const task = JSON.parse(raw);
    if (typeof task?.id !== "string" || !jobIdRe.test(task.id) ||
        (task.branch != null && task.branch !== job.branch)) throw Error("INVALID_JOB");
    validateTask(cfg, {...task,state:task.state??"new"}, task.id);
    const record = {operation:job.operation, dispatchDigest, jobId:task.id, acceptedAt:Date.now()};
    writeDurableNew(jobPath, JSON.stringify(record));
    return {status:200,body:{operation:job.operation, jobId:record.jobId, state:"ACCEPTED", acceptedAt:record.acceptedAt}};
  } catch {
    return {status:409,body:{operation:job.operation,error:"UNCERTAIN_DISPATCH"}};
  }
}

async function showSeparated(cfg, operation, jobId, record) {
  const { task } = await cliShow(cfg, jobId);
  const state = task.state;
  const billing = readBilling(cfg, operation, jobId);
  return {
    operation, jobId,
    accepted: { jobId, at: record.acceptedAt },
    provider: { state, branch: task.branch ?? null, resultBranch: task.result_branch ?? null, sha: task.sha ?? null },
    finished: ["done", "error", "cancelled", "archived"].includes(state),
    verifiedEvidence: null, // filled only by /result or /inspect verification
    cost: billing ? { status: "REPORTED", ...billing } : { status: "PENDING" },
  };
}

async function handleShow(cfg, body) {
  const { operation, jobId, record } = parseJobRef(cfg, body);
  return { status: 200, body: await showSeparated(cfg, operation, jobId, record) };
}

async function verifiedFor(cfg, operation, jobId, record) {
  const { task } = await cliShow(cfg, jobId);
  const state = task.state;
  if (state === "new" || state === "running") return { state: "running", providerState: state };
  if (state !== "done") return { state: "failed", providerState: state };
  const intent = readJson(join(operationDir(cfg, operation), "intent.json"));
  if (!intent || intent.dispatchDigest !== record.dispatchDigest) throw Error("INTENT_CONFLICT");
  const resultBranch = task.result_branch;
  if (task.branch !== intent.branch || !validBranch(resultBranch) ||
      [intent.branch, "main", "master", "production", "develop"].some(b => b.toLowerCase() === resultBranch.toLowerCase()))
    throw Error("RUNNER_RESULT_BRANCH_MISMATCH");
  if (typeof task.sha !== "string" || !shaRe.test(task.sha)) throw Error("RUNNER_RESULT_NOT_VERIFIABLE");
  const verified = await verifyResult(cfg, { branch: resultBranch, baseSha: intent.baseSha, files: intent.files, providerSha: task.sha });
  return { state: "done", task, intent, verified };
}

async function verifyPullRequest(cfg, found, number) {
  if (!Number.isSafeInteger(number) || number <= 0) throw Error("RUNNER_RESULT_INCOMPLETE");
  const path = "/repos/" + cfg.repository.split("/").map(encodeURIComponent).join("/") + "/pulls/" + number;
  const response = await fetch(new URL(path, "https://api.github.com"), {
    headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + cfg.githubReadToken },
    signal: AbortSignal.timeout(10000), redirect: "error", cache: "no-store",
  });
  if (!response.ok) throw Error("RUNNER_PR_NOT_VERIFIED");
  const pr = await response.json();
  if (pr.number !== number || pr.merged !== false || pr.head?.repo?.full_name !== cfg.repository ||
      pr.base?.repo?.full_name !== cfg.repository || pr.head?.ref !== found.task.result_branch ||
      pr.base?.ref !== found.intent.branch || pr.head?.sha !== found.verified.sha ||
      pr.base?.sha !== found.intent.baseSha) throw Error("RUNNER_PR_SCOPE");
}

// Verify the owner-selected GitHub Actions workflow, not a job name or
// arbitrary status context supplied by the Runner. The workflow definition
// must be unchanged from the authorized base, and only runs on the verified
// exact result head from this repository/branch can satisfy the gate.
async function verifyHeadChecks(cfg, found) {
  const repo = cfg.repository.split("/").map(encodeURIComponent).join("/");
  const path = "/repos/" + repo + "/actions/workflows/" + cfg.workflowId;
  const get = async (pathname, query) => {
    const url = new URL(pathname, "https://api.github.com");
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const res = await fetch(url, {
      headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + cfg.githubReadToken },
      signal: AbortSignal.timeout(10000), redirect: "error", cache: "no-store",
    });
    if (!res.ok) throw Error("RUNNER_CHECKS_UNAVAILABLE");
    return res.json();
  };
  const workflow = await get(path, {});
  if (workflow.id !== cfg.workflowId || workflow.state !== "active" ||
      typeof workflow.path !== "string" || !/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(workflow.path))
    throw Error("RUNNER_CHECKS_WORKFLOW");
  const headSha = found.verified.sha;
  const digestAt = async (sha) => sha256(await git(cfg, ["show", sha + ":" + workflow.path], true));
  if (await digestAt(found.intent.baseSha) !== await digestAt(headSha))
    throw Error("RUNNER_CHECKS_WORKFLOW_CHANGED");
  const result = await get(path + "/runs", { head_sha: headSha, per_page: "100" });
  if (!Number.isSafeInteger(result.total_count) || !Array.isArray(result.workflow_runs) ||
      result.total_count > 100 || result.total_count !== result.workflow_runs.length)
    throw Error("RUNNER_CHECKS_UNAVAILABLE");
  const matching = result.workflow_runs.filter(run => run &&
    run.workflow_id === cfg.workflowId && run.head_sha === headSha &&
    run.head_branch === found.task.result_branch && run.head_repository?.full_name === cfg.repository &&
    run.repository?.full_name === cfg.repository && (run.event === "push" || run.event === "pull_request"));
  if (matching.some(run => !Number.isSafeInteger(run.id) || run.id < 1 ||
      !Number.isSafeInteger(run.run_number) || run.run_number < 1))
    throw Error("RUNNER_CHECKS_UNAVAILABLE");
  matching.sort((a, b) => b.run_number - a.run_number || b.id - a.id);
  const latest = matching[0];
  if (!latest || latest.status !== "completed" || typeof latest.conclusion !== "string")
    throw Error("RUNNER_CHECKS_PENDING");
  if (!Number.isSafeInteger(latest.run_attempt) || latest.run_attempt < 1)
    throw Error("RUNNER_CHECKS_UNAVAILABLE");
  let passed = latest.conclusion === "success";
  if (passed) {
    const jobs = await get("/repos/" + repo + "/actions/runs/" + latest.id + "/attempts/" + latest.run_attempt + "/jobs", { per_page: "100" });
    if (!Number.isSafeInteger(jobs.total_count) || !Array.isArray(jobs.jobs) ||
        jobs.total_count > 100 || jobs.total_count !== jobs.jobs.length)
      throw Error("RUNNER_CHECKS_UNAVAILABLE");
    passed = cfg.requiredJobs.every(name => {
      const matches = jobs.jobs.filter(job => job?.name === name);
      return matches.length === 1 && matches[0].head_sha === headSha &&
        matches[0].status === "completed" && matches[0].conclusion === "success";
    });
  }
  return {
    checks: passed ? "PASSED" : "FAILED",
    checkEvidence: { workflowId: cfg.workflowId, runId: latest.id, attempt: latest.run_attempt, headSha },
  };
}

async function handleResult(cfg, body) {
  const { operation, jobId, record } = parseJobRef(cfg, body);
  const found = await verifiedFor(cfg, operation, jobId, record);
  if (found.state !== "done") return { status: 200, body: { operation, jobId, state: found.state, providerState: found.providerState } };
  const billing = readBilling(cfg, operation, jobId);
  const pullRequest = pullRequestFromTask(cfg, found.task) ?? billing?.pullRequest ?? null;
  if (pullRequest === null) {
    // Finished and verified, but no verifiable PR number exists yet.
    return { status: 409, body: { operation, jobId, state: "done", error: "RUNNER_RESULT_INCOMPLETE" } };
  }
  if (!billing) {
    // Cost only settles with verifiable billing evidence. Pending —
    // never zero — and the finished result is not emitted without it.
    return { status: 409, body: { operation, jobId, state: "done", error: "RUNNER_COST_PENDING" } };
  }
  if (billing.pullRequest === null) throw Error("RUNNER_RESULT_INCOMPLETE");
  if (billing.pullRequest !== pullRequest) throw Error("RUNNER_COST_SCOPE");
  await verifyPullRequest(cfg, found, pullRequest);
  const review = found.verified.complete ? "APPROVED" : "CHANGES_REQUESTED";
  return { status: 200, body: {
    state: "done", operation, jobId, repo: cfg.repository, branch: found.intent.branch,
    baseSha: found.intent.baseSha, pullRequest, actualMicrousd: billing.actualMicrousd,
    billingReferenceHash: sha256(billing.billingReference),
    review, reviewedSha: found.verified.sha, resultBranch: found.task.result_branch,
  } };
}

async function handleInspect(cfg, body) {
  const { operation, jobId, record } = parseJobRef(cfg, body);
  const pullRequest = body.pullRequest;
  if (!Number.isSafeInteger(pullRequest) || pullRequest <= 0) throw Error("INVALID_JOB_REQUEST");
  const found = await verifiedFor(cfg, operation, jobId, record);
  if (found.state !== "done") throw Error("RUNNER_JOB_NOT_DONE");
  await verifyPullRequest(cfg, found, pullRequest);
  const v = found.verified;
  const checks = await verifyHeadChecks(cfg, found);
  return { status: 200, body: {
    repo: cfg.repository, branch: found.intent.branch, resultBranch: found.task.result_branch, baseSha: found.intent.baseSha,
    merged: false, sha: v.sha, files: v.files, diff: v.diff, complete: v.complete, ...checks,
  } };
}

async function handleReview(cfg, body) {
  const { operation, jobId, record } = parseJobRef(cfg, body);
  const { sha, diffHash } = body;
  if (typeof sha !== "string" || !shaRe.test(sha) || typeof diffHash !== "string" || !/^[a-f0-9]{64}$/.test(diffHash))
    throw Error("INVALID_JOB_REQUEST");
  const found = await verifiedFor(cfg, operation, jobId, record);
  if (found.state !== "done") throw Error("RUNNER_JOB_NOT_DONE");
  // Deterministic scope review only: the verdict covers the exact diff
  // that verification produced for this head — nothing else is reviewed.
  if (found.verified.sha !== sha || found.verified.diffSha256 !== diffHash) throw Error("RUNNER_REVIEW_DIFF_MISMATCH");
  return { status: 200, body: { review: found.verified.complete ? "APPROVED" : "CHANGES_REQUESTED", reviewedSha: sha } };
}

async function handleCost(cfg, body) {
  const { operation, jobId } = parseJobRef(cfg, body);
  const billing = readBilling(cfg, operation, jobId);
  if (!billing) return { status: 409, body: { operation, jobId, error: "RUNNER_COST_PENDING", cost: { status: "PENDING" } } };
  if (Number.isSafeInteger(body.pullRequest) && body.pullRequest > 0 && body.pullRequest !== billing.pullRequest)
    throw Error("RUNNER_COST_SCOPE");
  return { status: 200, body: { operation, pullRequest: billing.pullRequest, actualMicrousd: billing.actualMicrousd, billingReference: billing.billingReference, accuracy: "REPORTED" } };
}

async function handleTerminalCost(cfg, body) {
  const { operation, jobId, record } = parseJobRef(cfg, body);
  const intent=readJson(join(operationDir(cfg,operation),"intent.json"));
  if(!intent||intent.dispatchDigest!==record.dispatchDigest)throw Error("INTENT_CONFLICT");
  const {task}=await cliShow(cfg,jobId);
  if(task.branch!==intent.branch)throw Error("RUNNER_RESULT_BRANCH_MISMATCH");
  if(!["done","error","cancelled","archived"].includes(task.state))throw Error("RUNNER_JOB_RUNNING");
  const billing=readBilling(cfg,operation,jobId);
  if(!billing)throw Error("RUNNER_COST_PENDING");
  // This proof reconciles money only. It is never an accepted PR/result.
  return {status:200,body:{operation,jobId,repo:cfg.repository,branch:intent.branch,baseSha:intent.baseSha,
    providerState:task.state,actualMicrousd:billing.actualMicrousd,billingReferenceHash:sha256(billing.billingReference)}};
}

async function handleStop(cfg, body) {
  if (!body || typeof body.operation !== "string" || !uuid.test(body.operation) ||
      typeof body.jobId !== "string" || !jobIdRe.test(body.jobId)) throw Error("INVALID_JOB_REQUEST");
  const dir = operationDir(cfg, body.operation);
  const record = readJson(join(dir, "job.json"));
  if (!record || record.jobId !== body.jobId) throw Error("RUNNER_CANCEL_SCOPE");
  const intent = readJson(join(dir, "intent.json"));
  if (!intent || intent.model!==cfg.model||intent.project!==cfg.project||intent.dispatchDigest !== record.dispatchDigest) throw Error("RUNNER_CANCEL_SCOPE");
  const terminal = new Set(["done", "error", "cancelled", "archived"]);
  const response = task => ({ status: 200, body: {
    operation: body.operation, jobId: record.jobId, providerState: task.state,
  } });
  const observe = async () => {
    const { task } = await cliShow(cfg, record.jobId);
    if (task.branch !== intent.branch) throw Error("RUNNER_CANCEL_SCOPE");
    return task;
  };
  const current = await observe();
  if (terminal.has(current.state)) return response(current);
  try {
    writeDurableNew(join(dir, "stop-intent.json"), JSON.stringify({ operation: body.operation, jobId: record.jobId }));
  } catch (error) {
    if (error?.code === "EEXIST") throw Error("RUNNER_CANCEL_UNCONFIRMED");
    throw error;
  }
  // At-most-once stop: a lost response is resolved by observing this job,
  // never by submitting stop again. This record is not billing evidence.
  await cli(cfg, ["agents:stop", record.jobId, "--project", cfg.project, "--json"]);
  const task = await observe();
  if (!terminal.has(task.state)) throw Error("RUNNER_CANCEL_UNCONFIRMED");
  return response(task);
}

const routes = {
  "POST /v1/runs": handleCreate,
  "POST /v1/runs/accepted": handleAccepted,
  "POST /v1/runs/show": handleShow,
  "POST /v1/runs/result": handleResult,
  "POST /v1/runs/inspect": handleInspect,
  "POST /v1/runs/review": handleReview,
  "POST /v1/runs/cost": handleCost,
  "POST /v1/runs/terminal-cost": handleTerminalCost,
  "POST /v1/runs/stop": handleStop,
};

// ------------------------------------------------------------ HTTP + HMAC

function sign(cfg, fields) {
  return createHmac("sha256", cfg.secret).update(JSON.stringify(["aion-runner-v2", ...fields])).digest("hex");
}
function verifyRequest(cfg, req, rawBody) {
  const ts = req.headers["x-aion-worker-timestamp"];
  const requestId = req.headers["x-aion-worker-request-id"];
  const signature = req.headers["x-aion-worker-signature"];
  if (typeof ts !== "string" || typeof signature !== "string" || typeof requestId !== "string" || !uuid.test(requestId)) return null;
  const at = Number(ts);
  if (!Number.isSafeInteger(at) || Math.abs(Date.now() - at) > 300000) return null;
  const model=req.headers["x-aion-worker-model"]??cfg.model;
  if(typeof model!=="string"||!(cfg.models??new Set([cfg.model])).has(model))return null;
  const bodyHash=sha256(rawBody);
  const expected = sign(cfg, ["request",ts,requestId,req.method,req.url,cfg.project,model,bodyHash]);
  const a = Buffer.from(expected), b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b) ? {requestId,bodyHash,model} : null;
}

async function main() {
  const cfg = configFromEnv(process.env);
  mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  // Container starts must explicitly mount a journal volume. A container
  // filesystem or a temporary directory cannot be the durable journal.
  if(process.env.AION_WORKER_REQUIRE_DATA_MOUNT==="1"){
    const mount="/data", data=realpathSync(cfg.dataDir);
    const mounts=readFileSync("/proc/self/mountinfo","utf8").split("\n").map(line=>line.split(" ")[4]);
    if(!data.startsWith(mount+"/")||!mounts.includes(mount))throw Error("WORKER_PERSISTENT_MOUNT_REQUIRED");
  }
  if(process.env.AION_WORKER_BOOTSTRAP_CLONE==="1"&&!process.env.NETLIFY_AUTH_TOKEN)throw Error("WORKER_NETLIFY_AUTH_REQUIRED");
  if (!existsSync(join(cfg.cloneDir, ".git"))&&process.env.AION_WORKER_BOOTSTRAP_CLONE==="1"){
    if(existsSync(cfg.cloneDir))throw Error("WORKER_CLONE_DIRECTORY_NOT_EMPTY");
    await runFixed("git",["-c","core.hooksPath=/dev/null","clone","--no-checkout","--no-tags","--",
      "https://github.com/"+cfg.repository+".git",cfg.cloneDir],{timeout:120000,githubReadToken:cfg.githubReadToken});
  }
  if (!existsSync(join(cfg.cloneDir, ".git"))) throw Error("WORKER_CLONE_MISSING");
  await checkCloneOrigin(cfg);
  await runFixed("netlify", ["--version"], { timeout: 15000 }); // fail closed without the official CLI
  const server = workerServer(cfg);
  server.listen(cfg.port, cfg.host, () => {
    console.log(JSON.stringify({ worker: "aion-netlify-agent-runner", host: cfg.host, port: cfg.port, project: cfg.project, repository: cfg.repository }));
  });
}

export function workerServer(cfg) {
  return createServer((req, res) => {
    // Liveness only: this never claims provider authorization, CI, billing
    // or a successful Runner operation.
    if(req.method==="GET"&&req.url==="/healthz"){
      res.writeHead(200,{"content-type":"application/json","cache-control":"no-store"});
      res.end(JSON.stringify({status:"ready",scope:"worker_process"}));
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => { size += chunk.length; if (size <= 65536) chunks.push(chunk); });
    req.on("end", async () => {
      let verified=null;
      const send = (status, body) => {
        const raw = Buffer.from(JSON.stringify(body));
        const ts = String(Date.now());
        res.writeHead(status, {
          "content-type": "application/json",
          "cache-control": "no-store",
          ...(verified?{
            "x-aion-worker-timestamp": ts,
            "x-aion-worker-request-id": verified.requestId,
            "x-aion-worker-signature": sign(cfg, ["response",ts,verified.requestId,req.url,cfg.project,verified.model,
              status,verified.bodyHash,sha256(raw)]),
          }:{}),
        });
        res.end(raw);
      };
      try {
        if (size > 65536) return send(413, { error: "BODY_TOO_LARGE" });
        const rawBody = Buffer.concat(chunks);
        verified=verifyRequest(cfg, req, rawBody);
        if (!verified) return send(401, { error: "UNAUTHENTICATED" });
        const handler = routes[req.method + " " + req.url];
        if (!handler) return send(404, { error: "NOT_FOUND" });
        const body = JSON.parse(rawBody.toString("utf8"));
        const result = await handler({...cfg,model:verified.model}, body);
        send(result.status, result.body);
      } catch (error) {
        const code = /^[A-Z][A-Z0-9_]{2,60}$/.test(error.message) ? error.message : "WORKER_ERROR";
        send(error.message === "UNKNOWN_JOB" || error.message === "INVALID_JOB_REQUEST" || error.message === "INVALID_CREATE_REQUEST" ? 400 : 502,
          { error: code });
      }
    });
  });
}

export {handleCreate,handleAccepted};
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
