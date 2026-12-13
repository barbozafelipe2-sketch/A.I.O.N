# Phase 04: classify a bounded recovery window

This isolated §20.9.5 helper classifies nominal projection results without
claiming, enqueueing, spending, notifying or storing. Input is one complete,
strictly ordered window (exclusive cursor, inclusive database-clock value),
with separate stable time identities. The caller supplies explicit lateness
seconds and, for CATCH_UP_BOUNDED, an explicit approved cap. SKIP marks times
strictly older than the threshold; CATCH_UP_BOUNDED uses eligible times
oldest first and identifies the remaining nominal slots separately. The
local input bound is not a catch-up default or permission to reset a cap on
each page.

This result is not persisted occurrence state. COALESCE, explicit budget
behavior, durable cursor/coverage, scheduling uniqueness across revisions,
authorization and transactional task/outbox creation remain separate gates.
