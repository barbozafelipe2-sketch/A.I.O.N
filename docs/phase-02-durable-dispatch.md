# Phase 02 — durable dispatch candidate

The internal service verifies an independent journal intent, reserves one
durable dispatch authorization under the current control epoch, validates
task and step leases/fences, and serializes the brain globally. An unknown
effect retains its reservation and the brain lock indefinitely until proof;
an expired lease is not proof of provider cancellation. The service does
not call a model or register a worker. It only supports the low-risk brain
operation; approval-bearing external tools remain unsupported.

A confirmed independent receipt can settle exactly one charge in the original
budget buckets, including across period boundaries. An overrun records the
full cost and disables dispatch. Settlement confirms money and provider
receipt, not message content or task completion. An uncertain receipt remains immutable. When the trusted chat executor has a
validated, durably staged response and its calculated cost, it can append a
distinct confirmed late receipt linked to both the original uncertainty and
the intent by hash, attempt, reservation and pricing version. Settlement uses
the same ledger key and original buckets; it never reruns the model. Missing
output/evidence remains blocked, and this does not add a live provider
reconciliation route or prove provider cost reporting.

Tests use disposable PostgreSQL and an in-memory conditional blob driver.
Production paid dispatch remains disabled. No deployment, provider key,
pricing decision or new resource is required by this batch.
