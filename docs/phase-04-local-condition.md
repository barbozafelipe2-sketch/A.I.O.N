# Phase 04 T11 — local condition admission proof

`claimLocalCondition` is an internal database entry point only. It is not mounted on an
HTTP route or scheduled function. The hosted VIGIA entry point still only processes
scheduled/manual rows. No condition writer, activation UI, scheduler loop, paid request, or external
event source is enabled by this slice.

The deliberately narrow condition is a rising `GTE` threshold of one source routine's
verified, completed, scheduled count results. The source is in the same active owner
scope and cannot be project-scoped or paid. Each counted occurrence joins its completed
task and its persisted result audit receipt; a client cannot submit observations.
The read is bounded at 100001 observations and over-limit evidence fails closed. The
first sample establishes a baseline without firing. Missing, duplicate, and regressed
evidence do not write. The counter is an observed count, not a wall-clock version;
retention that reduces the count blocks further advancement until a permitted new
revision or enough valid evidence reestablishes the previous floor.

Only an enabled zero-budget routine with the exact approved immutable revision, bounded
read-only intent, and open owner dispatch can evaluate. A routine row lock serializes
repeat attempts. State is keyed by owner/routine/revision. The state write, condition
occurrence, task, task event, and normal routine outbox are atomic. The occurrence key
includes the revision and transition; the task does not prove execution. No sample
values or source routine identifiers are emitted in the outbox projection.

The integration test uses synthetic owners and disposable PostgreSQL. It checks refusal
of another owner, no update for an incomplete result, rollback on forced outbox failure,
single admission across ten competing invocations, and no replay after evidence regresses.
Remaining T11 gates include an approved owner-facing authoring and activation flow, scheduler
integration, bounded recovery/retention semantics, and the hosted end-to-end test.

## Deterministic local worker

The separate claimConditionResult / finishConditionResult entry points opt into one
condition result, without changing runVigia. Claim verifies the immutable occurrence /
revision / approval / outbox identity, current enabled revision and persisted matched
state under locks. Completion rechecks them and the live fence, checkpoint and lease,
then writes one ROUTINE_CONDITION_RESULT audit receipt and publishes the existing outbox
in the same transaction. The receipt contains only transition 1, not the input count
or source routine. An invalidated condition produces no successful receipt.

The local integration test exercises another owner, abandoned lease recovery, stale
fence refusal, competing completion attempts, and condition invalidation after claim.

## Opt-in internal tick

runLocalTick accepts a server-only localConditions: true option. The existing Netlify
caller never passes it. The opt-in evaluates up to eight rotated, already approved
owner candidates and processes up to four existing local condition worker claims.
It does not register or enable a routine, add a public endpoint or allow externally
supplied evidence. A genuine authoring and approval flow for CONDITION, deployed
closed-app acceptance and retention/reconciliation policy remain separate.

## Opt-in local authoring

The shared authoring handler can be instantiated internally with localConditions: true.
The mounted Netlify default never does so. The create/edit body uses the existing
clientRequestId, name, confirmScope and (for edit) expectedVersion, plus exactly
spec: {kind: "CONDITION", sourceRoutineId: "<UUID>", threshold: <1–100000>}.
Source must be another same-owner, non-project, no-cost history-count routine.
No input supplies privileges, objective, evidence, operator, cost or execution settings.
The server compiles and hashes a fixed read-only spec.

Approval uses the same owner session, CSRF, recent reauthentication, revision ID,
spec hash, expected version, expiry, and idempotency checks as ordinary routines.
The source is checked again at approval. Approval does not enable the routine; the
normal owner revoke path remains usable. Edits produce a new unapproved revision.
Activation remains separate and requires the explicit internal routineControlHandler
option, a fresh owner session, CSRF and the current expectedVersion. The mounted
handler cannot activate conditions. Both the target and history source must have
current immutable read-only snapshots and live zero-cost activation grants, checked
under lock. Source disable alone does not revoke its historical evidence or grant;
revocation, expiry, wrong ownership or changed current revision blocks activation.
No condition UI, production activation, or hosted scheduler linkage is introduced.
