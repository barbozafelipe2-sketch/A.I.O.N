# Core F04 — persistent cognitive objectives and approved tool dispatch

## Execution

POST /api/v1/missions/cognitive accepts clientRequestId (UUID), title, objective, criteria, approve=true, priority (1–5) and maxRevisions (0–5, default 1). The authenticated owner must recently reauthenticate. Requires canonical origin, CSRF, AION_COGNITIVE_MISSIONS_ENABLED=1, shared core dispatch, routine sweep, hosted recovery and the existing paid execution gates. All flags remain off by default.

GET /api/v1/missions/cognitive/:id returns the active plan version, steps, status and result references. POST /api/v1/missions/cognitive/:id/cancel stops new child work. Already dispatched calls are reconciled using existing accounting; cancellation is not proof the provider aborted.

A free-text objective creates a planning child, validates the resulting dependency DAG, then executes each ready cognitive step through the existing chat executor. Synthesis and criteria review are separate paid cognitive steps. A failed review may create a new plan version carrying completed work without repeating it, within the approved revision count. Invalid plans, missing or inconsistent evidence, unavailable budgets and oversized dependency contexts are blocked or partial rather than falsely completed. A completed cognitive mission means the deliverable and model review are recorded; it is not independent factual validation or proof of an external action.

Child tasks share the root mission budget, global daily/monthly budgets, operation journal, lease/fence, queue, outbox, checkpoints and inbox receipts. The root/parent/active-step relationship is rechecked before claim and dispatch. Child prompts use only the approved objective and dependency outputs, not personal recall or old main-chat history. Their transcript is visible in the owner's main chat. Internal tool calls are disabled for those child steps, preserving the text-only mission scope. The existing registered deterministic objectives remain available.

## External tool requests

For an ordinary main-chat turn, externalRead may include dispatchMode:"ON_REQUEST" alongside input and allowModelAccess:true. With the existing external-read rollout enabled and explicit per-turn consent, the model may request aion_approved_external_read with empty arguments. It cannot pick a new operation or change the approved parameters. A validated proposal produces a durable request receipt bound to the exact consent hash; the next queued step executes the existing authenticated read outside SQL transactions. Confirmed results are persisted and replayed, uncertain reads are not automatically repeated. Existing BEFORE_BRAIN behavior is retained for older callers. The read can be chained with authorized internal tools and the reviewed native skill, using settled step receipts and a finite catalog.

## Verification and boundaries

No flags, credentials, infrastructure or deployed release changed. Test and build execution remain deferred. Before activation validate the full flow with real PostgreSQL, budget limits, scheduler, provider and crash/recovery cases, including cancellation before/after dispatch, stale fences, replan lineage, invalid plans, context limits, provider consent revocation, idempotency and all existing main/project-chat regressions.

This closes a substantial runtime path; it does not grant universal access to every integration or unrestricted autonomous external effects. Free missions currently generate text/analysis only. Model-driven external writes, arbitrary cross-project scope, artifact/code execution through the same dispatcher, and an end-user authorization UI remain separate integration work. The owner-facing mission endpoints are implemented; frontend management belongs to the interface front.
