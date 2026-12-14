# Mission tools — common runtime integration

The cognitive mission API accepts an optional tools array (up to eight explicit capabilities). Existing text-only requests are unchanged. No model-generated capability expands the owner's authorized tool list. The parent scope remains COGNITIVE_MISSION_V1/effect NONE for compatibility: it grants no implicit external effects; every TOOL node has a separate explicit grant and, for external effects, a fresh exact-payload approval.

## Admission and planning

- artifact: kind=artifact, format=pdf|docx|pptx|xlsx|zip|csv|json, name with matching extension, instruction. A dedicated cognitive draft returns JSON in the format accepted by the existing F07 codec. The runtime validates, renders, stores and independently reads the private object and hash. The model sees only the actual receipt in later synthesis and verification. No new paid model call in the renderer itself.
- workspace_write: kind=workspace_write, input matching workspaceWriteInput. Supports drive.createText, docs.appendText and sheets.appendRows. The exact owner-supplied destination and payload are immutable; no draft text can silently replace them. The existing OAuth, owned/private-file checks, Docs revision precondition and Sheets RAW handling remain in force. Gmail sending, Calendar mutation, GitHub arbitrary writes and public sharing are not supported by this adapter.
- runner: existing job schemas remain readable for historical missions and receipts, but new requests are rejected before admission with `NETLIFY_AGENT_RUNNER_UNAVAILABLE`.

The planner attaches the explicit tool steps after cognitive work, and synthesis/verification depend on settled tool receipts. Replans carry completed tool steps without reissuing effects. Draft and dependency text are bounded by the existing cognitive context limits; large document missions still require incremental production beyond these limits.

GET /api/v1/missions/cognitive/:id exposes pending external action input and paramsHash. POST /api/v1/missions/cognitive/:id/approve-tool takes {stepId,paramsHash,approve:true}; canonical origin, CSRF, active owner session and recent reauthentication required. Approval is bound to exact parameters and a short session expiry; expired approvals return to WAITING_APPROVAL. Cancellation blocks future work and does not falsely claim an in-flight provider call was stopped.

## Dispatch, budget, evidence

The existing shared scheduler selects prepared TOOL steps and sends aion.mission.tool.v1 through the existing AWL function. Wake carries only task, step and operation UUIDs; SQL rechecks active plan, dependency state, user, session, approval, kill switch, epoch and fences. A single SQL operation is reserved; execution happens outside SQL transactions. All effects use the existing global brain lock, mission/global budget buckets and independent intent/receipt journal. The local artifact and explicitly homologated zero-marginal-cost Workspace routes reserve one microdollar and settle zero additional model/provider charge. Hosting/storage costs are not included in that assertion. 

Provider output is not completion evidence until checkpoint, journal receipt and settlement are confirmed. Artifact and Workspace recovery can rebuild a lost outer checkpoint from exact private artifact fingerprint or the existing confirmed write receipt; a previously staged runner receipt may be settled locally, but the retired bridge is never contacted. A legacy attempt without local evidence stays uncertain. An ambiguous result stays RECONCILING, and pre-effect failures block for review rather than auto-retry. A failed check or requested changes in a runner receipt remains explicit evidence, not proof of successful release.

## Netlify Agent Runner

Netlify documents Claude Code using the project dashboard or the documented CLI and a run can consume credits and create branch/deploy-preview effects ([official overview](https://docs.netlify.com/build/build-with-ai/agent-runners/overview/)). This does not establish an authenticated in-app adapter that guarantees the Blueprint's per-run authorized scope, bounded cost, durable idempotency, independent verification, and reconciliation from a Netlify Function. Until that contract is verified, no app-triggered dispatch is composed. No alternate HTTPS bridge, undocumented Netlify endpoint, shell fallback or automatic model substitution is allowed.

## Rollout / validation

Requires existing production paid executor, shared scheduler, AWL, recovery, AION_COGNITIVE_MISSIONS_ENABLED and AION_MISSION_TOOLS_ENABLED. F07 flag and Node >=24 required for artifacts. Writes also require AION_INTEGRATION_WRITES_ENABLED and explicit zero-marginal-cost homologation. No runner bridge configuration is used. All new flags default off. API only; the mission UI needs to expose the new approvals and receipts. Run typecheck/build and hosted tests for all seven formats, invalid JSON, stale grant, expired/revoked session, duplicate wake, concurrent chat, cancellation, budget, crash before/after dispatch, ambiguous provider receipt, runner proof/price and no repeated effects after replan. No tests or deploy executed in this implementation round.
