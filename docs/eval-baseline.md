# Gate 02 — audited baseline (12 December 2026, New York)

Evidence SHA 3e5923c44b73dc4e587a6491ae42be6663bd6b63, CI
https://github.com/barbozafelipe2-sketch/A.I.O.N/actions/runs/49060111018
106 unit/contracts + 16 disposable PostgreSQL integration tests passed.
Lint, TypeScript, build, migrations twice and secret scan passed.
Provider is deterministic fixture; blob/journal driver is in-memory.
No live provider or crash-by-process-kill test in this run.

## Blueprint acceptance matrix

| ID | Evidence at baseline | Gate status |
|---|---|---|
| T01 | postgres-auth tests; hosted Google login not run | PARTIAL |
| T02 | phase02-durable admission replay/conflict | PASS fixture |
| T03 | serialized conversation admission; dedicated concurrent seq proof not in baseline | PARTIAL |
| T04 | staged response recovery in chat-executor; no hosted reconnect | PARTIAL |
| T05 | cursor/event code; full duplicate/expiry/resync UI proof not in baseline | PARTIAL |
| T06 | chat-executor immutable revisions, replay, scoped context and costs | PASS fixture |
| T07 | uploads interruption, conflicting hash, owner isolation | PASS fixture |
| T08 | chat-executor lossless chunk coverage, fixture window; >32k and real window not proven | PARTIAL |
| T09 | length-limited continuation fixture; actual provider truncation and process crash not proven | PARTIAL |
| T10 | durable-dispatch single global permit; stale leases internal mission | PASS fixture |
| T11 | durable-dispatch uncertain effect retains lock; actual running call lease expiry not proven | PARTIAL |
| T12 | outbox replay and staged receipt failure; process kill not tested | PARTIAL |
| T13 | no automatic provider retry; four-attempt combined failure not tested | NOT_RUN |
| T14 | durable-dispatch uncertain reservation and Gateway transport fixture | PASS fixture |
| T15 | internal mission three checkpoints and new pool; actual kill not proven | PARTIAL |
| T16 | external waiting scheduling/latency | NOT_RUN |
| T17 | control guards and epoch; full pause/cancel lifecycle absent | PARTIAL |
| T18 | provider proposal validation; no tool effects; full adversarial set not run | PARTIAL |
| T19 | real model/price/receipt golden set | BLOCKED |
| T20 | no scheduled idle model loop; hosted observation not run | PARTIAL |
| T21 | loss/restoration of SQL and independent journal | NOT_RUN |
| T22 | budget refusal and preserved segments; WAITING_BUDGET resume absent | PARTIAL |

Do not interpret PASS fixture as hosted verification. The four mandatory
contract documents are now present; this is the evidence matrix, not
authorization to close the gate.

## Release blockers

- Netlify current deploy 6b1db08fdf73c78a26d966e1 is locked and serves
  027dba8366ada42c2a8c59b000f32574451f04d5, not this baseline. Netlify
  production env names include OWNER_GOOGLE_SUB and SESSION_SECRET;
  actual values and identity are not verified. No explicit database URL,
  APP_ENV, model or executor activation flags listed; injected variables
  must be checked in live runtime. Do not infer database provisioning.
- npm production audit: 6 high, 6 moderate, 1 low, zero critical.
  High dependency families @netlify/functions, zip-it-and-ship-it,
  extract-zip, tar, toml and zod. Review reachability and safe upgrades;
  no forced audit fix and no dependency-review approval.
- Hosted OAuth, database migration, independent Blobs, SDK extension,
  Gateway pricing and real receipts remain unverified. Recovery requires
  explicit wake; autonomous recovery after lost first wake is not proven.
- Full process-kill, budget resume, cancellation, restoration, golden
  set and latency evidence are outstanding. F03 depends on Gate 02.

Audit patch adds durable read-only daily/monthly budget snapshot and
rechecks paid/admission flags before any new hosted wake or provider
permit. These changes require the next CI result; do not count them as
part of the baseline above. No deployment, model call or provisioning.

### Synthetic golden set added after the audited baseline

Run `bash tests/integration/run-local-mission-proof.sh` for the local
deterministic fixture matrix on a fresh loopback PostgreSQL database. Cases
cover Unicode message admission and output, separate input and output rates,
truncated partial delivery, budget denial before a model effect, replay
deduplication and cross-account result isolation. The fixture adapter and
journal are synthetic; only PostgreSQL and the actual chat pipeline are real.

Blueprint **F02-T19 remains BLOCKED** for live model quality, live
pricing/receipt reconciliation, and real cross-device session verification.
Passing this local matrix is not a hosted certification or phase closure.
