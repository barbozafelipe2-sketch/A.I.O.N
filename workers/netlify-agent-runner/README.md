# A.I.O.N. — Netlify Agent Runner worker (private)

Standalone worker for the A.I.O.N. Agent Runner front (`code_review` only).
The signed create endpoint starts approved runs using fixed Netlify CLI arguments.
The remote base branch must already exist at the approved SHA. A reservation
limits local admission only. Netlify can charge more than this amount.
An uncertain dispatch is never automatically repeated.
The integration contract lives in `docs/core-runner-worker-contract.md`.

This worker is **not** a Netlify Function, is never imported by the app,
and must never run in the production project. It runs on a private host
where the CLI is installed and authenticated.

## Prerequisites (operator, on the worker host)

1. Node.js ≥ 20.
2. The official Netlify CLI, installed by the operator
   (`npm install -g netlify-cli@27.17.0`) and authenticated for the worker's OS
   user (`netlify login`, or a `NETLIFY_AUTH_TOKEN` held only in the
   host's environment). The worker refuses to boot if `netlify` is not
   on `PATH`.
3. An **isolated** Netlify project linked to the single configured, authorized repository — not the production app project.
   Confirm the project ↔ repository link in the Netlify dashboard and
   take the project's immutable ID (UUID) from there. Nothing in this
   repository proves that such a project exists yet; creating and
   linking it is an owner step.
4. A dedicated evidence clone of the authorized repository on the host
   (its `origin` must point at that repository; the worker checks it
   and refuses anything else). The worker only fetches and reads Git
   objects — it never checks out, builds, merges or pushes.
5. A private data directory (mode `0700`) for the dispatch journal.

## Configuration (environment only — no values in this repository)

| Variable | Meaning |
|---|---|
| `AION_WORKER_HOST` / `AION_WORKER_PORT` | Bind address (default `127.0.0.1` / `8791`). Keep it loopback or on a private network behind TLS; requests are HMAC-signed, but the transport is not a public surface. |
| `AION_WORKER_SHARED_SECRET` | Shared secret with the A.I.O.N. hosted layer (≥ 32 chars). Same value as the app's `AION_RUNNER_WORKER_SECRET`. Provisioned by the owner on both sides; never committed. |
| `AION_RUNNER_PROJECT_ID` | UUID of the isolated Netlify project (see prerequisite 3). Same value as the app's `AION_RUNNER_PROJECT_ID`. |
| `AION_RUNNER_MODEL` | Primary configured provider-supported Claude Sonnet/Opus or GPT (Codex) identifier; also used for pre-existing missions admitted without a model. Same on app and host. |
| `AION_RUNNER_SONNET_MODEL` / `AION_RUNNER_OPUS_MODEL` | Optional exact provider-supported Sonnet and Opus identifiers. Configure the same values in the app and worker. Never configure two different models for a single Min/Max label. New A.I.O.N. missions require an explicit selected configured model; the worker signs and persists it with the dispatch. |
| `AION_WORKER_REPOSITORY` | The single authorized repository, `owner/name`. Create requests for any other repository are refused. |
| `AION_WORKER_ALLOWED_FILES` | JSON array with the authorized file scope; a job file outside it is refused before any intent is recorded. |
| `AION_RUNNER_GITHUB_READ_TOKEN` | Worker-only, repository-scoped credential with Contents, Pull Requests and Actions read access. Used for evidence REST lookups and Git HTTPS reads only, never passed to the Netlify CLI. |
| `AION_WORKER_DATA_DIR` | Absolute path of the dispatch journal (intents, accepted jobs, billing evidence). |
| `AION_WORKER_CLONE_DIR` | Absolute path of the evidence clone (prerequisite 4). |

## Run

```sh
npm start
```

The worker fails closed at boot on any missing/invalid configuration,
a missing clone, a clone whose origin is not the authorized repository,
or a missing CLI.

## Container host (persistent, one replica)

Build from `workers/netlify-agent-runner` with the included Dockerfile.
Use a private Linux container host with a TLS ingress, **one replica**, and
an explicitly attached durable named volume mounted at `/data` writable by
UID 1000. The container refuses to start without this mount. A mount's
presence alone does not prove persistence across deploys: the operator
must verify it survives replacement. Do not use the container writable layer,
Netlify Functions' temporary disk, a static Netlify site, or anonymous storage.

Provide the variables above as host secrets/configuration, plus:
- `NETLIFY_AUTH_TOKEN`: CLI credential authorized for the isolated project.
- `AION_WORKER_REQUIRED_WORKFLOW_ID`: immutable Actions workflow numeric ID.
- `AION_WORKER_REQUIRED_JOBS`: JSON array of required workflow job names.

The image binds on `0.0.0.0` and uses the platform `PORT` or 8791.
It bootstraps a no-checkout Git evidence clone using the read-only GitHub
credential; the clone is disposable while the journal must remain durable.
`GET /healthz` is process liveness only, not provider or job homologation.
Other endpoints require signed requests. Configure ingress to allow only
the application where possible; never give public callers the shared secret.

After a real HTTPS endpoint exists, set the A.I.O.N. app's
`AION_RUNNER_WORKER_URL` and matching `AION_RUNNER_WORKER_SECRET` in the
server environment, not client-side. Do not set a dummy URL or declare
provider availability based only on the health endpoint.

## Billing evidence (operator step)

Cost is never estimated by the worker. After a job finishes, the
operator deposits `billing.json` in the operation's journal directory
(`$AION_WORKER_DATA_DIR/<operation>/`) with the provider billing facts:

```json
{ "jobId": "<provider job id>", "pullRequest": 123, "credits": 42.5,
  "billingReference": "<provider billing reference>", "microusdPerCredit": 10000 }
```

Until that file exists and matches the recorded job, every cost answer
is `RUNNER_COST_PENDING` — pending, never zero.

## Hard limits

- One operation: `code_review`. One repository. Allowed files only.
- No shell, no generic command runner, no undocumented endpoint.
- No merge, no deploy, no publish — the agent is instructed to open a
  pull request from the separate Netlify result branch to the approved base branch. Netlify may generate a Deploy Preview; that is not a production publication.
- A recorded intent without a job ID means **uncertain dispatch**:
  the worker reports it and never creates again for that operation.
  Do not delete journal files to "retry"; reconcile the operation in
  the Netlify dashboard and in A.I.O.N. instead.

## App setup after the worker is hosted

Deployment of a static Netlify project alone does **not** provide this host.
Supply the actual HTTPS endpoint of the private persistent process, then set
`AION_RUNNER_WORKER_URL`, `AION_RUNNER_WORKER_SECRET`,
`AION_RUNNER_PROJECT_ID`, `AION_RUNNER_REPOSITORY`,
`AION_RUNNER_ALLOWED_FILES`, `AION_RUNNER_MODEL`, and both optional model
variables on the app. The repository and file scope must match the host.
Confirm isolation of the execution project, limited/temporary provider
credentials and restricted network before setting
`AION_RUNNER_ISOLATED=1`, `AION_RUNNER_TEMPORARY_CREDENTIALS=1`,
`AION_RUNNER_RESTRICTED_NETWORK=1` and enabling Runner in Settings. These
attestations cannot create the infrastructure. Keep the journal persistent,
including outstanding job and billing records.

The chat control and Mission Desk register a durable mission with the exact
model selected by the owner when the authenticated worker is configured.
Admission itself does not invoke the Runner. Approval is bound to that model,
repository, branch, base SHA and the requested files. The host validates the
model in the signed request, and reads/reconciliation/stop use the original
configured model, even if the owner later changes the selector. A legacy
single-model operation remains bound to the original `AION_RUNNER_MODEL`;
do not change or remove it before reconciliation completes.

The external host, matching credentials, authorized repo scope, CI workflow
and provider-billing receipt still require actual provisioning. The built-in
`/healthz` is only process liveness; neither the existence of an Agent Runner
project nor the historical success of an independent run proves connection
to A.I.O.N.
