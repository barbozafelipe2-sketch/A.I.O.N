# F02 1/5 — official hosted transport wiring

The official npm package @netlify/async-workloads 0.0.106 was resolved by
GitHub Actions from registry.npmjs.org using legacy peer resolution and
--ignore-scripts. Resolution run 49058172551 passed installation. The lock
delta has 1170 added entries, no removal or version change of existing
entries, and npm integrity metadata for each new package. The SDK includes
substantial transitive build/extension dependencies; audit before activation.
Lifecycle scripts are disabled in .npmrc. No team extension installation
or deploy is performed here.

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
