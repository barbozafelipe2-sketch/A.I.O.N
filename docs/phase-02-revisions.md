# F02 4/5 — immutable edits and regeneration

POST /api/v1/chat/messages/:id/revisions creates a new USER message with
revision_of_id, fresh clientMessageId and a new CHAT task. POST
/api/v1/chat/messages/:id/regenerate creates a new task against the same
original prompt and records the prior assistant response as the target.
The worker projects a new assistant generation linked by revision_of_id.
The original prompt, response, segments, receipts and charges are immutable.
Both routes require the existing authenticated owner, CSRF, admission gates,
expected message version and stable idempotency request ID. Conversation
locking rejects a stale/superseded target or a source with an active task.
Exact replays return the same receipt; changed payloads return 409.

The revision context is anchored at the original source sequence rather
than a later chronological turn. Subsequent normal chat excludes prior
versions from the bounded history when their replacement precedes the
source. This is an append-only revision history, not a full branch editor.
Prior effects are never replayed; the F02 executor has no external tools.
Regeneration requires a fresh reservation and its own accounting entry.
The UI labels prior/revised versions and offers explicit edit/regenerate.
Stored-text revisions are accepted through the API with owned READY
content; the UI inline editor does not replace a file in place.

CI uses deterministic provider fixtures, disposable PostgreSQL and
in-memory blob storage; no real model call or hosted deployment.
