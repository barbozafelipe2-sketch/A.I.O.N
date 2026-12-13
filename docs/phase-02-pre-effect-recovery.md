# F02 pre-effect recovery

An explicit insufficient-budget reservation failure rolls back the entire
reserve transaction. Park the task as WAITING_BUDGET with its exact quote,
preserving the current plan, step, operation and any committed segments.
The recovery sweep checks both current daily/monthly balances and the
durable dispatch switch. A new versioned wake reclaims the same prepared
operation, with new fences, only if there has NEVER been an attempt,
reservation or checkpoint for this step and all earlier steps are settled.
Expired hosted leases with the same proof can be requeued without a new
plan. An expired lease with an attempt still enters reconciliation.

This is explicit-wake recovery, not an autonomous scheduled service.
A retry after a released reservation, late provider receipt reconciliation,
pause/cancel, mission budget resume, and actual process-kill testing remain
separate. No additional deploy, scheduler, paid call or resource is enabled.
