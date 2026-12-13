# Phase 02 — outbox and lease recovery candidate

The chat outbox claims with a PostgreSQL deadline, publishes only a minimal
wake envelope, and acknowledges with a compare-and-set of the exact claim.
If acknowledgement is lost the same event identity can be redelivered.
The transport is injected, not a configured Netlify Async Workloads sender.
A published wake does not imply execution or a task result.

Expired hosted chat leases with no operation record can be requeued in a
transaction with a versioned wake and a durable conversation event. A task
with any recorded operation is conservatively sent to reconciliation;
neither lease expiry nor a lost message permits replay of a provider effect.
Fixture worker identities are excluded. Paused/cancel-requested tasks do not
receive a new wake. The real consumer, scheduler, provider receipt recovery,
and hosted transport still need composition and homologation.

The CI test proves claim exclusivity, same-event replay, stale-claim rejection,
concurrent lease recovery and a single new wake on disposable PostgreSQL.
No scheduled function, external network request or paid resource is enabled.
