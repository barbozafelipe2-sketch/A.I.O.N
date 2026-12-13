# F02 chat protocol

Authenticated MAIN routes: POST /api/v1/chat/messages, GET the same route
with signed cursor; GET /api/v1/chat/events; GET messages/:id/content and
messages/:id/segments; GET /api/v1/tasks/:id; POST messages/:id/revisions
and messages/:id/regenerate; POST /api/v1/chat/queue/recover.
All mutations require CSRF. Idempotent admission returns a stable receipt.
Revision endpoints additionally require expectedVersion, preserve original
rows, and anchor context at the original prompt sequence. Regeneration
creates a new operation/reservation and assistant revision.

Private uploads: POST/GET /api/v1/uploads, GET/DELETE uploads/:id,
PUT uploads/:id/parts/:partNo, POST uploads/:id/complete, GET
/api/v1/artifacts/:id/content. Text uses immutable SHA-256-verified parts,
quota and UTF-8 validation. Other attachments remain quarantined.
Original text can be sent by owned contentRef, subject to feature gates.
Oversized input uses bounded map/reduce with byte coverage; semantic
compression may lose details. Responses use numbered hashed segments.
The browser polls visible active tasks and reads segment pages; live
streaming and mobile real-browser homologation remain unverified.

A history page marks long inline, file-backed and streamed content as
deferred without embedding a text excerpt. The owner opens deferred content
through the separate authenticated message endpoint.

Chat status and history return only allowlisted, user-actionable task reason
codes. Unrecognized diagnostics remain internal and are not reflected in UI
responses.

The chat distinguishes an available read-only history from an unavailable
history. A failed current history request pauses send controls until a new
successful response confirms entitlement. Page loads cannot change that
entitlement, and delayed head responses cannot override a newer refresh.
