# F02 execution state machine

Canonical vocabulary: QUEUED, RUNNING, WAITING_USER, WAITING_APPROVAL,
WAITING_EXTERNAL, WAITING_BUDGET, RETRY_SCHEDULED, RECONCILING, PAUSED,
BLOCKED, PARTIAL, COMPLETED, FAILED, CANCELLED.

The domain transition guard is src/server/queue/state-machine.ts. The
implemented chat path claims QUEUED with task version and lease/fence,
creates a plan/step/operation, reserves money and authorizes a one-shot
dispatch. Staged output and independent receipt precede settlement and
projection. Length continuations and map/reduce produce a new versioned
wake. Unknown effects enter RECONCILING and keep the global brain lock.
Expired lease alone does not prove cancellation. Recovery of a staged
result does not dispatch a second provider call. A safe pre-effect
failure may block, not claim success.

This is not a claim that all 14 transitions are exposed by the hosted
runtime: automatic retry, safe pre-dispatch requeue after an operation
exists, pause/cancel endpoints, WAITING_BUDGET resume, WAITING_EXTERNAL
scheduling and late receipt reconciliation are still incomplete.
The kill switch increments its durable epoch. Environment paid gates are
revalidated before new claims/permits, without treating a stop as proof of
cancellation. Recovery remains distinct from new execution.
