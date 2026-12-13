# F04-05 · Transactional admission

Internal claimDue(pool, owner, routine) handles a single candidate under a short PostgreSQL row lock.
Only UTC ONCE and INTERVAL with zero budget, no project, matching version/scope,
active owner and enabled dispatch are eligible. The activation layer must validate and authorize
the stored intent. There is no public route, scheduled function or routine consumer here.

The database clock defines one complete recovery window (SKIP or CATCH_UP_BOUNDED).
Over 256 slots, invalid specs or off-grid cursors abort without progress. A future scheduler
must isolate these errors and provide recovery for oversized windows. Skips are durable.
A null next_due_at means exhausted. All writers must lock the routine before comparing
nominal instants across revisions. An empty result means no new tasks, not completion.

ROUTINE_OCCURRENCE_QUEUED is distinct from chat. Before enabling dispatch, implement
authorization snapshots, current permission and budget checks, civil and condition handling,
coalescing, worker recovery and hosted acceptance tests. No external effects are enabled.

Integration coverage in tests/integration/routine-claim.test.ts uses the disposable CI database.
