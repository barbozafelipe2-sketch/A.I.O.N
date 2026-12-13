# F02 executor composition

The single chat executor consumes a versioned claim check from the SQL outbox.
It creates a plan, cognitive step, operation and leases, obtains a bounded
quote, reserves money, writes independent journal intent and uses the
one-shot durable permit before the model call. It stages the validated
output privately, records an independent receipt and settles exactly one
charge. A recovered worker can finalize a staged response without repeating
the model. Partial or non-response proposals are never marked complete.

The current slice uses only the accepted inline user message, with no external
tools. Full context, segmented generations, uploads, and revisions belong to
the following F02 work packages. Unknown external results remain blocked for
reconciliation; there is no blind retry or automatic unlocking. The test
uses disposable PostgreSQL, a fake conditional blob driver and a deterministic
BrainAdapter only; it is not a live provider or process-kill test.

The platform composition uses the documented Netlify Gateway credentials,
explicit verified pricing/URL, real owner lookup and opt-in gates. The Async
Workloads sender uses the documented router REST API. No subscriber or
scheduler is registered: the approved SDK must be installed with its frozen
lockfile and extension availability verified. Do not enable admission,
executor, dispatch or any paid gate before this registration and hosted
tests. No package install, deployment or paid call in this batch.

References:
https://docs.netlify.com/build/async-workloads/sending-events/
https://docs.netlify.com/build/async-workloads/get-started/
https://docs.netlify.com/build/ai-gateway/overview/
