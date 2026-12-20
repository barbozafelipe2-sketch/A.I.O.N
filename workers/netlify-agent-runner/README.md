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
   (`npm install -g netlify-cli`) and authenticated for the worker's OS
   user (`netlify login`, or a `NETLIFY_AUTH_TOKEN` held only in the
   host's environment). The worker refuses to boot if `netlify` is not
   on `PATH`.
3. An **isolated** Netlify project linked to the authorized repository
   (`barbozafelipe2-sketch/A.I.O.N`) — not the production app project.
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
| `AION_RUNNER_MODEL` | Explicitly selected, provider-supported Claude Sonnet/Opus or GPT (Codex) model identifier for `agents:create` (same value as the app's). The worker chooses only the matching CLI agent family; it never substitutes models. |
| `AION_WORKER_REPOSITORY` | The single authorized repository, `owner/name`. Create requests for any other repository are refused. |
| `AION_WORKER_ALLOWED_FILES` | JSON array with the authorized file scope; a job file outside it is refused before any intent is recorded. |
| `AION_RUNNER_GITHUB_READ_TOKEN` | Worker-only credential with read access to pull requests in the single authorized repository. Used only for the GitHub REST lookup, not passed to subprocesses. |
| `AION_WORKER_DATA_DIR` | Absolute path of the dispatch journal (intents, accepted jobs, billing evidence). |
| `AION_WORKER_CLONE_DIR` | Absolute path of the evidence clone (prerequisite 4). |

## Run

```sh
npm start
```

The worker fails closed at boot on any missing/invalid configuration,
a missing clone, a clone whose origin is not the authorized repository,
or a missing CLI.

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
