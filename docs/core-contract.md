# A.I.O.N. Core — F02 contract

Private single-owner system, canonical Blueprint 1.0 chapter 20.7.
The only active conversational identity is MAIN per user. Owner identity is
Google issuer/sub and server-side session; no user-supplied owner ID.
The durable acceptance boundary returns 202 after the SQL transaction
writes the message, task, outbox and idempotency receipt. 202 means accepted,
not completed. One global brain lock and immutable journal intent precede
each paid call; no automatic fallback model and no external tools in F02.
Any unknown result keeps its reservation until positive reconciliation.

Original content, revisions, generation segments, task/operation state and
financial evidence are distinct records. Private objects are accessed via
owner-scoped verified manifests. Model output is a proposal, not authority.
Only proven, settled results are projected. No memory semantics or F03
features are claimed. Hosted gates remain off.

See api-contract.md, data-contract.md, phase-02-*.md and eval-baseline.md.
The gate is open; the tested slice is not a production certification.
