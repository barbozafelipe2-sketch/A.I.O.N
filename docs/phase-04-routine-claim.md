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
