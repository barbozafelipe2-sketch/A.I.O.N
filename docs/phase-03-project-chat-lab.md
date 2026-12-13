# Private project chat lab

This deterministic PostgreSQL fixture is not an HTTP route and is not wired to
the hosted dispatcher. Admission locks the active owned project before accepting
inline text, and pins project identity in the idempotency hash, task scope, and
source message. The worker verifies these boundaries again, commits one fixed
local response in the source project, and returns the same result on retry.
No model, outbox event, attachment, or public project chat activation is included.
