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
nominal projection, including civil adjustment and offset. No activation API ships here.

The database clock defines a complete recovery window (SKIP or CATCH_UP_BOUNDED).
Up to 256 UTC slots or 12 civil date projections including lookahead are evaluated per claim.
Oversized windows, invalid specs and off-grid cursors abort without progress. A scheduler must
isolate errors and handle oversized windows separately. A null next_due_at means exhausted.
Writers must lock the routine before comparing instants across revisions. An empty result
means no new tasks. A queued occurrence has not executed.

ROUTINE_OCCURRENCE_QUEUED remains separate from chat. Scheduled functions, conditions,
coalescing, effect dispatch, worker recovery and hosted acceptance are pending.
Integration coverage in tests/integration/routine-claim.test.ts uses the disposable CI database.
