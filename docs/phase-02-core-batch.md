# Phase 02 core batch

Authenticated chat HTTP transport reuses the existing admission, history,
event and segment services. All routes derive ownership from the session and
require the PostgreSQL identity pool. Admission stays disabled until explicit
AION_CHAT_ADMISSION_ENABLED=1 after actual executor/provider homologation.
The UI exposes real history and receipts, never a simulated model response.
A pending message ID is retained per owner and tab until receipt. Current
transport limit and unsupported private object references remain explicit.

The 14-state guard table is a domain candidate; its evidence must come from
locked records. A three-step, database-only internal proof stores plan,
checkpoints, audit evidence and exactly one terminal result; it recovers an
expired lease and rejects stale worker writes. It has no hosted route and
does not execute external tools. CI uses a disposable PostgreSQL instance.

The durable budget candidate atomically reserves all relevant buckets,
creates a reserved attempt and intent audit record, and allows release only
before dispatch. The same-database audit record is not the independent
journal required for paid effects. No paid dispatcher or provider is wired.

Remaining code gates: provider adapter with verified model/pricing/usage,
independent journal and reconciliation/settlement, real queue publisher and
consumer, global cognitive lock, private object storage/upload manifests,
context and long output continuation, revisions/regeneration and complete
runtime recovery. The production login, migration and worker tests require
a hosted deployment. No phase completion is claimed.
