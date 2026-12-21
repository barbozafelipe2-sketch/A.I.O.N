# Core F04 — persistent cognitive objectives and approved tool dispatch

## Execution

POST /api/v1/missions/cognitive accepts clientRequestId (UUID), title, objective, criteria, approve=true, priority (1–5) and optional owner-supplied maxRevisions and deadlineAt (UTC, enforced before advancing a new step; no assertion of provider cancellation). The authenticated owner must recently reauthenticate. Requires canonical origin, CSRF, AION_COGNITIVE_MISSIONS_ENABLED=1, shared core dispatch, routine sweep, hosted recovery and the existing paid execution gates. All flags remain off by default.

GET /api/v1/missions/cognitive/:id returns the active plan version, steps, status and result references. POST /api/v1/missions/cognitive/:id/cancel stops new child work. Already dispatched calls are reconciled using existing accounting; cancellation is not proof the provider aborted.

A free-text objective creates a planning child, accepts complete planning pages with explicit hasMore, checkpoints each page, validates the combined dependency DAG, then executes each ready cognitive step through the existing chat executor. Synthesis and criteria review are separate paid cognitive steps. A failed review may create a new plan version carrying completed work without repeating it, until the criteria are met, the owner-specified cap or deadline is reached, the budget stops the mission, or a review fails to improve the prior set of satisfied criteria. Invalid plans, missing or inconsistent evidence, unavailable budgets and oversized dependency contexts are blocked or partial rather than falsely completed. A completed cognitive mission means the deliverable and model review are recorded; it is not independent factual validation or proof of an external action.

Child tasks share the root mission budget, global daily/monthly budgets, operation journal, lease/fence, queue, outbox, checkpoints and inbox receipts. The root/parent/active-step relationship is rechecked before claim and dispatch. Child prompts use only the approved objective and dependency outputs, not personal recall or old main-chat history. Their transcript is visible in the owner's main chat. Internal tool calls are disabled for those child steps, preserving the text-only mission scope. The existing registered deterministic objectives remain available.

A planning page must fit the existing bounded child output and may only append distinct, dependency-valid nodes. The next planning page has scheduling priority over work so final synthesis, effects, and verification are added only once. The current runtime retains a 2 MB encoded graph safety envelope and bounded context/request bytes; it reports partial rather than dropping dependencies or claiming completion. Large pages must be emitted as complete JSON chunks; there is no reconstruction from truncated invalid JSON.

## External tool requests

For an ordinary main-chat turn, externalRead may include dispatchMode:"ON_REQUEST" alongside input and allowModelAccess:true. With the existing external-read rollout enabled and explicit per-turn consent, the model may request aion_approved_external_read with empty arguments. It cannot pick a new operation or change the approved parameters. A validated proposal produces a durable request receipt bound to the exact consent hash; the next queued step executes the existing authenticated read outside SQL transactions. Confirmed results are persisted and replayed, uncertain reads are not automatically repeated. Existing BEFORE_BRAIN behavior is retained for older callers. The read can be chained with authorized internal tools and the reviewed native skill, using settled step receipts and a finite catalog.

## Verification and boundaries

This contract does not change flags, credentials, infrastructure, or the deployed release. Before activation validate the full flow with real PostgreSQL, budget limits, scheduler, provider and crash/recovery cases, including cancellation before/after dispatch, stale fences, replan lineage, invalid plans, context limits, provider consent revocation, idempotency and all existing main/project-chat regressions.

## Chat-origin missions

For eligible, recently reauthenticated chat turns, the normal worker can propose a durable mission after considering the request in context. Mentioning an extension alone does not select a route. The tool contract offers supported private downloadable artifacts (PDF, DOCX, PPTX, XLSX, ZIP, CSV, JSON and static HTML) only when mission tools and the artifact library are enabled. Unsupported effects (including publication/hosting and arbitrary repository edits) are not granted by a proposal. Progress and completion are linked to the originating conversation.

When both the contextual routing and artifact capabilities are enabled for a newly accepted chat turn with a live mission session, the legacy text-to-PDF classifier no longer intercepts that turn. Otherwise the existing PDF compatibility route retains its original gates. Saved legacy tasks and receipts are unchanged and still use their original recovery path.

A mission can re-open a settled public search snapshot only while the source proof is still retained and valid. If it becomes invalid, the mission blocks; it does not repeat the search with the old consent. No automatic onward lookup, cross-project access, external write or hosted website publication is implied. Frontend consent and management belong to the interface front.

## Interface handoff: public search in the existing composer

- For a normal chat message, use the same durable chat submission and eventual response. Do not branch from `publicSearchIntent(draft)` into `startWeb` before the regular admission checks. Preserve the explicit standalone web flow until the unified route is available and verified; do not send both requests for one action.
- An inline Main Chat message with a selected text file or quote can send a **separate** user-edited and visibly confirmed outbound query as `publicSearch: { query, confirmPublic: true }` alongside the existing message, IDs, and CSRF token. The server checks the active owner session and exact query and pins references independently. Do not derive or fill the outbound query from the attachment, quote, or private chat history. No confirmation means no grant; the private message and references can still be sent.
- Keep the same confirmed query and `clientMessageId` for retry. A query change or removing approval changes the payload and is not a retry. Do not silently fall back to legacy search when the combined request is rejected. This contract does not allow combined search for projects, revisions or primary stored text.
- Interface acceptance: normal and confirmed mixed turns each use one receipt; file-only and declined confirmation send nothing to a search provider; reload/retry uses the same receipt; review confirms that only the exact approved public query leaves the private context. The interface change is not part of this backend commit.


### Deadline and recovery (convergence lot 4)

An explicit owner deadline is optional; no new implicit expiry is introduced. The mission desk exposes the deadline and priority (1 urgent, 5 low). When the deadline is reached, an undispatched queued child with no operation or lease is cancelled atomically with the root's partial outcome. An unexecuted waiting tool preparation may also end as partial. Dispatched, uncertain or leased work remains with its original recovery protocol. No provider effect is retried by the deadline path.

### Memory and VIGIA convergence

A competing personal memory candidate must still reference the current active canonical value when confirmed. Corrected/superseded memory provenance is excluded from automatic history and summary recall (the visible conversation remains intact). Related stored summaries are invalidated; exact paid-permit proofs are still checked. Lexical recall ranks eligible scope rows before limiting the result, not only the newest 512. This is not embedding-based semantic search.

The local tick reports sublane failures after giving independent enabled lanes their turn within the existing budget; it does not retry ambiguous claims. The hosted conditional/coalesced pilot remains opt-in. PostgreSQL CI is a rehearsal, not proof of hosted offline execution or restoration.


### Persistent memory and bounded local associative retrieval

The existing private memory API, personal recall, project recall, linked
personal recall and summary recall are enabled by default in production,
subject to their explicit opt-outs, live owner/project permissions, link
scope, intact confirmed provenance, and memory revision/revocation checks.
The dedicated maintenance lane runs even without general automation and
consolidates one complete **2,500-message** window per sweep, independently
for Main Chat and each active project. It advances a durable cursor in the
existing summary manifest; invalidated windows are not reconstructed.
Account reset boundaries and superseded/deleted/corrected sources are excluded.
The V2 extractive summary hashes ordered source identities and verified
inline/segment content digests; it samples across the entire window, labels
omissions, and retains all source identities. It does not pretend to be a
full semantic rewrite or destroy the original history. The existing
owner-confirmed, budget-settled semantic synthesis continues to accept V1
and V2 base summaries.

Retrieval adds accent folding, bounded multilingual concept associations and
distributional expansion from co-occurrence in up to 24 intact source
messages within the same owner/conversation/project. Direct query matches
precede associated matches; results still carry exact hash proofs checked
again immediately before provider dispatch. No external embeddings, vector
database, provider call or additional billed generation are introduced.
This is local associative/lexical semantic matching, not general dense
embedding similarity. Full model-based embedding search requires a separately
configured and cost-accounted embedding provider/index, and remains
unimplemented. Existing personal decisions still require owner confirmation;
consolidation never silently promotes a model-generated claim to memory.
