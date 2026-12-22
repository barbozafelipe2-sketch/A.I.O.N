# Netlify Agent Runner — worker integration contract

Status: implemented 2026-12-14 (owner decision of 2026-12-14, audit
bloco 3/5 — autonomous dispatch restored behind the homologation flag,
the durable capability gate and an exact owner approval per job; see
`docs/core-mission-tool-dispatch.md`). This document is the contract
between the two halves of that dispatch:

- **A.I.O.N. app side** — the capability gate, mission runtime,
  approval, budget and receipt/recovery logic. The transport client is
  `src/server/coding/netlify-worker-transport.ts`
  (`createNetlifyWorkerTransport`), injected by the hosted layer as
  `deps.runnerTransport` / `composeCodeRunner(rt, env, transport)`.
- **Worker side** — `workers/netlify-agent-runner/`, a standalone Node
  process on a private host that runs the official Netlify CLI. It is
  never a Netlify Function and never part of the app build: the CLI
  does not exist in the Functions environment, and the operator helper
  (`scripts/agent-runner-operator.mjs`) is likewise workstation-only.

Nothing here changes a flag or a default. With
`AION_RUNNER_HOMOLOGATED` off, or without a bound transport, runner
requests keep failing closed with `NETLIFY_AGENT_RUNNER_UNAVAILABLE`.

## In-project mission dispatch versus code execution

A configured native production worker in `aion-agent` can receive the
mission-tool wake through the existing authenticated Background Function.
The wake carries only task, step and operation IDs. PostgreSQL remains
the source of truth and checks ownership, approval and the exact
operation before execution. A 202 means scheduled, not completed.
AWL remains a legacy transport where native dispatch is not enabled;
an uncertain native send never immediately falls back to AWL.

This does not run repository code inside the app Function. The current
adapter still needs an isolated executor and still returns PR evidence;
it cannot directly integrate changes into `main`. GitHub installation
access, background queue availability and code execution are separate
requirements. Do not grant the execution environment access to
production secrets or give it a credential that can write to `main`.

For direct-to-main delivery, use a separate trusted GitHub writer with an
installation scoped to the authorized repository. Verify the exact tested
candidate, allowed paths and expected base; only fast-forward the authorized
ref while the base still matches. A rejected update remains pending rather
than forcing the branch, bypassing rules or rerunning the executor. Publishing
is a separate operation. This direct-to-main delivery is not implemented by
the wake transport change.

## Roles and scope

- One operation only: `code_review` — a runner job whose request
  carries `actions` including `open-pr`, on the single authorized
  repository, from an approved `baseSha`, on the job's working branch
  (`aion/…`), touching only the job's allowed files.
- The worker's CLI surface is closed to three fixed argv calls, run
  with `execFile` and `shell: false`:
  `netlify agents:create --agent claude --model <model> --branch <branch> --prompt <built prompt> --project <projectId> --json`,
  `netlify agents:show <jobId> --project <projectId> --json`, and
  `netlify agents:stop <jobId> --project <projectId> --json`
  (the same documented subcommands the operator helper uses).
  No shell, no generic command runner, no undocumented endpoint, no
  merge, no deploy, no publish.
- The Netlify project is an **isolated** project linked to the
  authorized repository — never the production app project
  (`aion-agent`). Its immutable ID (UUID) is configuration, supplied
  by env on both sides after the owner verifies the project ↔
  repository link in the Netlify dashboard. This repository contains
  no such project ID and no worker site; neither is assumed.

## Authorization binding (before any dispatch)

1. App side: `runBound` (capabilities) calls the durable capability
   gate's `authorizeOnce` with the exact binding
   `{owner, operation, kind, paramsHash, ceiling, deadline}` and only
   then invokes the transport. The mission runtime additionally
   claims the operation (`provider_ref = runner:pending:<operation>`)
   in `beforeStart`, before `createRun` is called.
2. Worker side: every request must carry a valid HMAC-SHA256
   signature (shared secret in server env on both sides; never in the
   repository). Protocol v2 signs a JSON array binding the timestamp,
   unique request ID, method, path, configured project/model and exact
   body hash. The response signature additionally binds the original
   request ID and body hash, the HTTP status and the response hash.
   Both sides reject timestamps outside a 300-second window. Upgrade
   the app and worker together; v1 responses are not accepted.
3. Worker side, before `agents:create`: the create payload is
   revalidated against the worker's own configured scope (repository
   equality, allowed-files subset, branch pattern, base SHA shape,
   objective bounds) and the approved base commit is confirmed to
   exist in the authorized repository. Only then is the durable
   intent recorded (below).

## Durable intent and the real job ID

- Before `agents:create`, the worker writes
  `<dataDir>/<operation>/intent.json` with an exclusive create
  (`wx`) plus fsync, containing the digest of the exact dispatch
  payload (operation, repo, branch, baseSha, objective, files), the
  project and the model.
- As soon as the CLI answers, the worker persists
  `<dataDir>/<operation>/job.json` (atomic replace + fsync) and only
  then responds `{jobId, state: "ACCEPTED"}`. It never waits for a
  pull request; the app persists the same ID (`onAccepted`) and the
  mission finishes later through recovery.
- A repeated create for the same operation with the same payload
  returns the recorded job ID (idempotent replay). A recorded intent
  **without** a job ID is an **uncertain dispatch**: the worker
  answers `UNCERTAIN_DISPATCH` and never creates again for that
  operation. A payload that differs from the recorded intent is
  `INTENT_CONFLICT`. Journal files are never deleted to force a
  retry; uncertain operations are reconciled by the owner.

## Result states — always separated

The worker never collapses these three states:

1. **Job accepted** — a real provider job ID exists and is persisted
   on both sides.
2. **Job finished** — `agents:show` for that same ID reports a
   terminal provider state (`done`, `error`, `cancelled`, `archived`).
3. **Verified evidence** — for a `done` job, the worker verifies the
   change against GitHub refs with fixed git argv calls in its
   dedicated evidence clone, following the operator evidence model
   (`scripts/agent-runner-evidence.mjs`): the provider-reported head
   SHA equals the live `ls-remote` of the separate result branch; the commit
   chain from `baseSha` is linear (≤ 32 commits, single parents);
   every commit touches only the job's allowed files; the diff is
   non-empty. Checks are reported `NOT_RUN` — the worker runs no CI.
   The review verdict is a **deterministic scope review** over that
   verified diff (`APPROVED` only when every check above passes and
   the diff fits the proof bound; otherwise `CHANGES_REQUESTED`). It
   is not a semantic code review, and nothing in this contract merges
   or publishes anything.

`readRunResult` emits the finished-job object the mission runtime
validates (`state: "done"`, operation, jobId, repo, branch, baseSha,
pullRequest, actualMicrousd, review, reviewedSha) only when all three
states hold **and** billing evidence is available. It also includes the
separate `resultBranch`. The reported base branch must match the approved
job. The worker verifies the GitHub pull request's head, base, repository
and unmerged state using a repository-scoped read-only token; it never
treats the number alone as proof.

## Cost — verifiable receipt or pending

- Cost exists only as operator-deposited billing evidence:
  `<dataDir>/<operation>/billing.json` with `{jobId, pullRequest,
  credits, billingReference, microusdPerCredit}`. The worker checks
  the job ID against the recorded job and converts
  `credits × microusdPerCredit` into `actualMicrousd`, returned with
  accuracy `REPORTED` and re-verified app-side by
  `verifiedRunnerCost` against the gate ceiling.
- Without that evidence, every cost answer is `RUNNER_COST_PENDING`.
  Cost is **never** reported as zero, an estimate is not a receipt,
  and neither an estimate nor a timeout is a spending cap — the cap
  remains the capability gate's `ceiling` on the A.I.O.N. side.
- A pull-request number is emitted only from a recognized provider
  field (`pull_request` / `pullRequest` / a `…/pull/<n>` URL for the
  authorized repository) or from the billing evidence; if neither
  exists, the result is `RUNNER_RESULT_INCOMPLETE`. A PR number is
  never invented.

## Endpoints (worker, POST, JSON, HMAC-signed)

| Route | Purpose | Transport method |
|---|---|---|
| `/v1/runs` | start one approved job and persist its provider ID | `createRun` |
| `/v1/runs/accepted` | read an already persisted acceptance by exact dispatch digest; no CLI call | `recoverAcceptedRun` |
| `/v1/runs/show` | `agents:show` by the recorded ID; separated states | (diagnostics) |
| `/v1/runs/result` | finished + verified result for recovery | `readRunResult` |
| `/v1/runs/inspect` | verified proof (scope/history/diff) for a known PR | `inspectPullRequest` |
| `/v1/runs/review` | deterministic scope verdict for a verified head/diff | `reviewCommit` |
| `/v1/runs/cost` | billing-backed cost report or `RUNNER_COST_PENDING` | `readRunCost` |
| `/v1/runs/stop` | owner-requested stop for the exact operation and saved job ID, followed by provider-state verification | `stopAcceptedRun` |

`inspectPullRequest` and `reviewCommit` resolve their context
(operation, job, branch, base) from runs created or recovered via
`readRunResult` in the same app process — the recovery flow calls
`readRunResult` before `verifyExistingCodeReview` — and fail closed
(`RUNNER_INSPECT_CONTEXT_MISSING` / `RUNNER_REVIEW_CONTEXT_MISSING`)
instead of guessing.

The app checks the signed billing response for its operation and PR,
records the reported amount, and persists only a SHA-256 digest of the
billing reference. The worker includes that same digest in a recovered
result. Deploy app and worker together for this contract: the app leaves
a recovered result without the digest pending. Legacy staged receipts
remain readable and do not gain a fabricated digest.

## Configuration (names only; values live in env, never in the repo)

App side: `AION_RUNNER_WORKER_URL`, `AION_RUNNER_WORKER_SECRET`,
`AION_RUNNER_PROJECT_ID`, `AION_RUNNER_MODEL` — plus the existing
runner block (`AION_RUNNER_HOMOLOGATED`, `AION_RUNNER_REPOSITORY`,
`AION_RUNNER_ALLOWED_FILES`, and the isolation attestations).
Worker side: see `workers/netlify-agent-runner/README.md`. Set
`AION_WORKER_REQUIRED_WORKFLOW_ID` to the owner-reviewed numerical GitHub
Actions workflow ID in the authorized repository and set
`AION_WORKER_REQUIRED_JOBS` to a JSON array of the exact required Actions
job names. A successful workflow with skipped or absent required jobs is
not sufficient. Grant Actions read access
for the worker's existing GitHub read credential. Choose a workflow that
automatically checks the Runner's PR or result branch, actually validates
the intended code, and does not expose production secrets. The worker
never runs or reruns this workflow itself. It reads the latest eligible
result bound to the exact verified head, and checks that the workflow file
matches the one at the authorized base. Missing or running checks wait;
a non-success result preserves billing and evidence but is not accepted
as a completed mission. A successful scope review does not replace CI.

A local timeout or pause never sends STOP. A signed request for an
owner-cancelled mission can stop only its durably accepted job. The worker
persists a single stop intent before invoking the CLI, then observes the
provider state; on an ambiguous response it only observes, never resends.
A stopped job without a PR has no automatic settlement contract here.
Execution termination is recorded separately and the reservation stays
pending for reconciliation rather than assuming zero cost.

## Homologation requirements (before any real dispatch)

- Verify the installed CLI's `agents:create` / `agents:show --json`
  schema against the fields this contract relies on (`id`, `state`,
  `site_id`, `branch`, `result_branch`, `sha`, and how a pull request
  is referenced). The dispatch doc already requires this check before
  any paid use; field names that differ must be reconciled here
  first, never worked around at runtime.
- Confirm the isolated project's repository link and that the agent
  works on the job's branch and opens its PR from it.
- Run one owner-approved pilot job end to end (create → accepted ID →
  done → verified evidence → billing-backed cost) with
  `AION_RUNNER_HOMOLOGATED` still off everywhere except the pilot
  environment.

## Paid-dispatch boundary and terminal settlement

Approved jobs may start without a provider-enforced spending ceiling.
The local reservation limits admission. Actual charges can exceed it.
The worker verifies the remote base branch against the approved SHA,
persists the intent and makes at most one CLI create attempt per operation.
Existing jobs remain observable and stoppable through the signed endpoints.

The signed `/v1/runs/terminal-cost` proof is bound to the exact job,
operation, repo, approved branch and base. It requires a terminal provider
state and the existing operator-reconciled billing evidence, but the
billing evidence may omit the PR. This is financial evidence only, without
validating a deliverable. An unreported amount remains pending. Store only
the billing reference digest in the mission receipt. Deploy app and worker
together to enable this protocol. The worker passes subprocess-specific
allowlisted environment names; use a dedicated private execution account
and its scoped credentials.

### Choosing a model for assisted GitHub work

The authenticated operator-plan form defaults to the configured Sonnet.
For new operator plans configure `AION_RUNNER_OPERATOR_MODEL=claude-sonnet-5-6` and `AION_RUNNER_OPERATOR_OPUS_MODEL=claude-opus-5-6` once the isolated Runner project supports those models. Opus 5.5 remains accepted for existing exact-version plans; other Opus values do not enable it. The selected model is written into the exported
plan and included in the CLI's exact approval hash. Export does not launch or
charge. Execution still requires explicit per-task approval on the workstation.
This is not the chat selector and does not enable paid in-app dispatch or relax
spending, scope, or recovery protections.
