# F02 3/5 — context and segmented generation

Original inline or owned READY text is verified byte-for-byte. Context is
bounded by source sequence and per-call allowance. Oversized input is not
truncated: a UTF-8 coverage manifest preserves offsets and hashes. Under
AION_CHUNKED_CONTEXT_ENABLED=1, each range is processed in a distinct
budgeted map step, adjacent digests are reduced in a bounded tree, and one
answer is projected after all nodes succeed. ReadRange retrieves only
relevant verified blob parts. Invalid/incomplete or oversized digests stop
as PARTIAL; no perfect semantic retention by a model is claimed.

Valid length-limited output can queue a new operation of the same task and
generation under AION_CONTINUATION_ENABLED=1. Hashed ordered segments are
committed before each next call, prior suffix is verified, and repeated
hashes or detectable tail overlap stop automatic concatenation. A lost
receipt is recoverable without calling the model again. Unknown results
or truncated JSON are not invented. Each call uses separate accounting.

AION_CHUNKED_CONTEXT_ENABLED, AION_STORED_TEXT_ENABLED and
AION_CONTINUATION_ENABLED stay disabled pending hosted validation.
No provider call, manual deployment or Agent Runner is made here.

The chat UI can submit an owned READY text artifact using a stable client
message ID. Segment pages track message versions, so a final segment
committed after a prior read remains available after status changes.
