# F02 execution state machine

Canonical vocabulary: QUEUED, RUNNING, WAITING_USER, WAITING_APPROVAL,
WAITING_EXTERNAL, WAITING_BUDGET, RETRY_SCHEDULED, RECONCILING, PAUSED,
BLOCKED, PARTIAL, COMPLETED, FAILED, CANCELLED.

The domain transition guard is src/server/queue/state-machine.ts. The
implemented chat path claims QUEUED with task version and lease/fence,
creates a plan/step/operation, reserves money and authorizes a one-shot
dispatch. Staged output and independent receipt precede settlement and
projection. Length continuations and map/reduce produce a new versioned
wake. Unknown effects enter RECONCILING and keep the global brain lock.
Expired lease alone does not prove cancellation. Recovery of a staged
result does not dispatch a second provider call. A safe pre-effect
failure may block, not claim success.

This is not a claim that all 14 transitions are exposed by the hosted
runtime: automatic retry, safe pre-dispatch requeue after an operation
exists, pause/cancel endpoints, WAITING_BUDGET resume, WAITING_EXTERNAL
scheduling and late receipt reconciliation are still incomplete.
The kill switch increments its durable epoch. Environment paid gates are
revalidated before new claims/permits, without treating a stop as proof of
cancellation. Recovery remains distinct from new execution.

### Private deterministic mission fixture

The Phase 02 DB-only proof exposes no hosted mission endpoint. Its internal
owner-scoped observation returns only status, version, committed step keys and
verification state. Internal pause, resume and cancel require the observed
version and the principal's user ID. The task lock serializes controls against
checkpoint commits; if pause wins, the old worker loses its fence and the
uncommitted step can be claimed after resume. Cancellation preserves completed
checkpoints and cancels only unfinished steps. Tasks with operation records
are not eligible for these controls: external or uncertain effects require
separate reconciliation and cannot inherit these transitions.

The fixture's owner-facing progress only counts consecutive checkpoints tied
to the active plan and each finished step's fence. A non-null result pointer
alone does not verify a mission: the final checkpoint must match that pointer
and its source digest and word count must agree with prior checkpoints.

The private proof pins its source message version and digest at admission.
Missing or changed source data (including an older fixture without that pin)
blocks the mission without overwriting checkpoints. It must be admitted
again by the owner rather than resumed against silently changed input.

Fixture leases and checkpoint reads also bind to the task's active plan.
Neither the claimant nor a worker holding an earlier lease can commit a step
for a superseded plan.

The private proof parks a mission with `MISSION_CHECKPOINT_INVALID` if the
earlier checkpoint is missing, malformed, or inconsistent. This clears the
lease without reporting a result or discarding previously committed evidence.

The optional read-only lab proof status route requires an authenticated owner
and `AION_MISSION_PROOF_STATUS_ENABLED=1` (off by default). It returns status,
version, completed step keys and verification only; not checkpoints, source
digests, receipts, or commands. Chat task reads remain scoped to CHAT only.

Proof status optionally provides one of two safe guidance values:
`READMIT_FROM_CURRENT_SOURCE` when the pinned source changed, and
`REVIEW_PROOF` for other blocked or unverified completed missions.
Raw internal reasons are never included. Guidance does not perform a retry
or start a mission.

Private fixture callers can supply a stable request UUID. The owner-scoped
admission reservation and mission receipt are atomic with the task, plan and
steps. Concurrent retries return the original task; the same UUID cannot
select a different source. This is not a public mission submission route.

Disabling an account prevents new private proof admissions, claims, status
reads, and controls. An already leased step will park without a checkpoint
if the account is disabled before commit. No hosted retries are added.

When that same status gate is enabled, the private proof pane can discover up
to 12 recently admitted proof missions from the authenticated active account.
The read-only list exposes identifiers and creation timestamps only. Chat
tasks, source data, result data and other accounts remain out of scope.

The proof view shows a timestamp for each validated checkpoint. A terminal
task whose evidence fails verification is labelled as ended without verified
proof, never as a verified completion. No checkpoint payload is shown.

For local testing, the owner can download the current proof summary as JSON
without another server request. It carries the mission ID, version, status,
verification, guidance and checkpoint timestamps; no source text, account
data, raw checkpoint or result payload. It is unsigned and not a system receipt.
