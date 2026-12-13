# Phase 04: explicit occurrence identity storage

This migration leaves existing occurrence rows unchanged. Legacy rows have no
version/identity information; do not infer it from their old occurrence key.
A new explicit row binds the version to the same user and routine. Scheduled
time identities are unique for a routine across all revisions. Manual,
condition and coalesced occurrences do not occupy that scheduled key; their
writer contracts still need implementation. The writer must compute a
canonical time identity, and distinguish local civil time from a UTC anchor.
This storage change does not compute a schedule, enqueue jobs, grant
authorization, or mount a worker. Wall-time, budget and authorization snapshot
fields and the transactional outbox are separate work.

The UTC and civil schedule projectors already produce canonical identities.
The pure overlap predicate compares two projections for the same routine by
nominal identity or UTC instant, including when a revision changes schedule
kind. It is a contract for future transactional reconciliation, not a
substitute for the database constraint or a scheduler. Do not compare against
unverified or inferred legacy slot identity. No historical data is written.
