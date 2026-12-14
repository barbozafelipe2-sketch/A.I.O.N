# F04-05 · Transactional admission

Internal claimDue(pool, owner, routine) locks a single candidate. It accepts UTC ONCE/INTERVAL
and local DAILY/WEEKLY/MONTHLY with explicit DST policies and a persisted due instant.
Only non-project, zero-budget routines with matching scope, active owner and enabled dispatch qualify.

Admission requires a live APPROVED ROUTINE_ACTIVATE record for the same user. Its resource is
the routine version UUID in PostgreSQL text form. Both params_hash and spec_hash must equal
the lowercase hex SHA-256 of PostgreSQL UTF-8 JSONB text for the complete spec. Future writers
must use the same database representation and issue a fresh approval for every new version.
Older unapproved versions stay blocked. This persistent activation check does not consume a
dispatch or authorize any downstream effect. The worker must separately recheck permissions,
revocation, cost and dispatch limits. The outbox carries the approval and version IDs and
nominal projection, including civil adjustment and offset. Activation requires an existing approval. The control API cannot issue one.

The database clock defines a complete recovery window (SKIP or CATCH_UP_BOUNDED).
Up to 256 UTC slots or 12 civil date projections including lookahead are evaluated per claim.
Oversized windows, invalid specs and off-grid cursors abort without progress. A scheduler must
isolate errors and handle oversized windows separately. A null next_due_at means exhausted.
Writers must lock the routine before comparing instants across revisions. An empty result
means no new tasks. A queued occurrence has not executed.

ROUTINE_OCCURRENCE_QUEUED remains separate from chat. Conditions,
coalescing, effect dispatch, worker recovery and hosted acceptance are pending.
Integration coverage in tests/integration/routine-claim.test.ts uses the disposable CI database.

## F04-05 controls and scheduled admission

POST /api/v1/routines/:id/enable and /disable take only expectedVersion (positive integer).
Both require owner session and X-CSRF-Token. Enable also requires recent reauthentication,
a pre-existing version with enabled=true in the signed intent, a valid cursor and approval,
and open global dispatch. A stale version returns 409. Same-state requests with the current
version do not write. Disable preserves pending tasks, cursor and approved spec. Resume applies
the original lateness policy. The management UI is still pending.

routine-sweep declares a provisional 15-minute Netlify schedule. Leave AION_ROUTINE_SWEEP_ENABLED
unset until private hosted testing. Disabled invocations exit before opening the database.
The schedule itself may still invoke the function after deployment. With the flag set to 1,
the function uses the authenticated database configuration and OWNER_GOOGLE_SUB, rotates
through at most eight candidates per invocation, and rechecks each under lock. Candidate
selection currently ranks the owner's due set. Add a due index and benchmark before scaling.
Partial failures are reported after processing peers. No worker, payment or AI call runs here.
For rollback remove the flag, disable routines if needed and inspect already queued tasks.

## Owner API for zero-cost read-only routines

POST /api/v1/routines accepts clientRequestId (UUID), name, confirmScope=true and spec.
The spec contains schedule (existing UTC or civil projection input), objective, acceptanceCriteria,
scope {read:true}, latePolicy, maxLatenessSeconds and maxCatchUp only for CATCH_UP_BOUNDED.
PATCH /api/v1/routines/:id replaces this intent with expectedVersion and a new request ID.
Both start paused, calculate the first slot at or after the database clock and require fresh consent.
The internal spec enabled field represents the intended active state. Only routines.enabled gates admission.

GET the collection (100 latest) or an individual ID to review the spec, revisionId, specHash,
version, nextDueAt, approval status and expiry. POST /api/v1/routines/:id/approve requires
revisionId, specHash, expectedVersion, confirmScope=true, a fresh clientRequestId and expiresAt
in UTC with millisecond precision. Approval requires recent reauthentication. It does not enable
the schedule. Use /enable separately. Renew expired consent by submitting a new revision.
All mutations require CSRF. Repeating a successful management request returns the original
receipt, not current state. Reusing its ID with different data returns a conflict.
There is no write capability, project access, paid effect or worker in this API.

## VIGIA local history worker

Only the following explicit fields in the approved spec opt into this operation.
The other draft fields and approval steps above remain required.

    "operation": "COUNT_PRIOR_OCCURRENCES",
    "objective": "Count prior scheduled occurrences of this routine",
    "acceptanceCriteria": ["Return one nonnegative integer"]

Counts earlier persisted SCHEDULED slots of this routine across revisions, including skipped
and unsuccessful slots. It does not count successes or infer an operation from free text.
GET /api/v1/routines/:id/results returns the latest 50 verified counts as decimal strings.

Both AION_ROUTINE_SWEEP_ENABLED and AION_ROUTINE_WORKER_ENABLED must equal 1 for hosted
execution. Keep off until private validation. Each scheduled invocation handles up to four
claims. An exclusive 60-second lease and increasing fence guard the checkpoint. On the next
eligible sweep after expiry a new attempt reconstructs the same input from the occurrence,
revision and approval, and rechecks global controls. No external call is retried.
Final count evidence, task, occurrence, step, event and outbox acknowledgement commit together.
A revoked or expired approval blocks completion. Paused and cancellation-requested tasks
are excluded. Disabling a routine stops future admissions only. Global dispatch off stops
the worker. Other operations, general mission execution and hosted recovery remain pending.

## Rotinas and Aprovações

The owner panel lists the latest 100 non-project, zero-budget schedules. It creates
and edits COUNT_PRIOR_OCCURRENCES. Civil wall times use the named zone. Start,
end and approval expiry use device time. The owner supplies the expiry and must
separately enable an approved revision. The worker indicator reflects environment
switches only. Global dispatch and valid credentials are still required.

POST /api/v1/routines/:id/revoke requires CSRF and expectedVersion. It pauses the
schedule and atomically revokes all approved activation grants for that owner and
routine, including prior revisions. The worker rechecks grants before committing
a result. A pause alone does not revoke consent. Edit to request fresh consent.

## T10 · Manual admission and occurrence history

POST /api/v1/routines/:id/run-now accepts clientRequestId (UUID) and expectedVersion.
It requires an authenticated owner, recent reauthentication, CSRF, enabled worker
and sweep switches, global dispatch and an active non-exhausted approved schedule.
Only the existing zero-cost COUNT_PRIOR_OCCURRENCES operation is admitted.
No caller-provided operation, budget, timestamp or permissions are accepted.

The routine lock serializes manual admissions with edits and scheduled claims.
A retry with the same request ID and original expectedVersion returns the same
task and occurrence while authorization remains valid. A new request does not
move next_due_at, increment the routine version or consume a scheduled slot.
Manual occurrences do not count toward the scheduled-history total. The response
confirms admission only. Processing waits for the next available worker sweep.

GET /api/v1/routines/:id/occurrences returns up to ten slots in descending
scheduled_for and UUID order. Pass next as the before parameter for older rows.
The server resolves cursor timestamps under the owner and routine filter.
Only completed tasks with matching stored evidence expose the verified count.

## Private COALESCE authoring and activation

The existing authoring and control handlers can be instantiated internally with
localCoalescing: true. Their mounted exports never opt in. The private list capability
is coalescingAuthoringAvailable, with coalescingActivationAvailable only when the
caller also explicitly exposes activation. The normal draft/edit body accepts
latePolicy COALESCE only for the exact HISTORY_COUNT objective, criterion, read-only
scope and zero-cost server-compiled spec. maxCatchUp and arbitrary cost/effect fields
are rejected. Ordinary calendar options do not change.

Approval checks the same owner, CSRF, recent reauthentication, expected version,
immutable revision, canonical digest and expiry; an approval leaves the routine
paused. Only the explicit local control variant can enable it, and a manual Run
now cannot bypass this policy. The native tick and grouped worker require a separate
internal opt-in. The PostgreSQL test reproduces an overdue cursor across three
nominal slots and checks a single durable grouped result. No production capability
or closed-app deployment is implied.
