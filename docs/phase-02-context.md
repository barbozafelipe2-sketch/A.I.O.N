# F02 3/5 — context and segmented generation

The current request is loaded from its original inline text or owned READY
manifest and verified byte-for-byte. Previous same-conversation history is
bounded by source sequence and per-call input allowance. Oversized original
input is not truncated: a lossless UTF-8 chunk coverage manifest is persisted
before any reservation and the task is blocked with an explicit reason.
Multi-call processing of oversized input is not implemented by this patch.

Each validated response is committed as hashed ordered segments. A valid
length-limited response can queue another step of the same task and
generation when AION_CONTINUATION_ENABLED=1. Each continuation uses a fresh
operation and reservation, includes the verified previous suffix, and rejects
exact repeated segments and detectable tail repetition. Invalid JSON or
non-response proposals stop as PARTIAL, not invented text. Recovery of
settled output stays idempotent. Budget failures preserve existing segments.

The UI reads segments via the owned paginated endpoint. AION_STORED_TEXT_ENABLED
and AION_CONTINUATION_ENABLED remain off until hosted validation; no model,
Netlify deploy or Agent Runner is invoked. No arbitrary total message length
cap is introduced; physical storage and per-call bounds still apply.
