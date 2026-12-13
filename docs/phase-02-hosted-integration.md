# F02 1/5 — official hosted transport wiring

The initial official SDK 0.0.106 was resolved in run 49058172551 but
introduced 1170 lock entries and a production-tree audit of 36 high, 25
moderate and 3 low findings. Non-forced npm audit fix (49058779653)
increased high findings to 37 and was rejected. The npm-recommended
official SDK 0.0.92 passed frozen installation, typecheck, unit/contracts
and build in run 49058938691. It adds only three entries relative to the
pre-integration lock and changes no existing package version. Remaining
audit: 6 high, 6 moderate, 1 low, zero critical; high findings involve
existing dependency families @netlify/functions, zip-it-and-ship-it,
extract-zip, tar, toml and zod. Do not claim these are all exploitable
at runtime or all newly introduced. Major upgrades require separate
compatibility review; the dependency-review gate remains off. No forced
audit fix or lifecycle scripts. The resolver workflow is removed after
use; its historical runs are retained. No extension installation or deploy.

The workload subscriber registers aion.chat.wake.v1 and aion.chat.recover.v1
using asyncWorkloadFn. Admission schedules publication after HTTP 202 using
Netlify waitUntil. SDK sendStatus, not HTTP status alone, controls outbox
acknowledgement. Recovery sweeps expired leases and staged results, reopens
stale published wakes only at the same task version, and publishes one
eligible task. Same-owner concurrent chats wait rather than reserve against
an already-running task. No public arbitrary executor route or idle cron.

Before hosted activation: review npm audit and bundle; install/verify Async
Workloads extension at team level (it may incur compute credits on deploy);
configure APP_ENV=production for Functions explicitly (netlify.toml build
environment is not runtime configuration), confirm database migrations and
owner login, Gateway price/model/URL and Blobs, AWL API key, and the executor
gates including AION_AWL_DEPENDENCIES_REVIEWED. Explicitly authorize any
scheduled recovery policy/credits; the recovery event can be triggered
through the authenticated router. The durable control endpoint now requires actual owner authorization, recent reauth and AION_PAID_DISPATCH_HOMOLOGATED=1 for enablement; it refuses unresolved reservations/operations and replayed enables cannot undo a stop. Disable remains available without paid gates. The authenticated recovery route /api/v1/chat/queue/recover allows an explicit recovery sweep without an idle cron. All gates remain
off. Hosted transport and provider smoke tests require the consolidated
deploy. No guarantee of automatic recovery from a lost first publication
without an external recovery wake.

References:
https://docs.netlify.com/build/async-workloads/writing-workloads/
https://docs.netlify.com/build/async-workloads/sending-events/
https://docs.netlify.com/build/functions/api/#waituntil
