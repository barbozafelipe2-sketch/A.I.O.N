# Phase 02 — durable authentication preparation

The PostgreSQL auth-flow and session adapters reuse the existing schema.
OIDC state consumption is atomic; the verifier and nonce use authenticated
encryption and a purpose-separated key. Session identifiers are UUIDs, token
hashes are persisted, and stale session touches cannot undo revocation.

The CI migration job exercises these adapters on disposable PostgreSQL, not a
production database. Production wiring is deliberately unchanged and remains
fail closed. Before enabling it, complete a transactional login rotation plus
issuance, owner lookup and allowlist verification, durable budget/control
integration, Netlify Database provisioning and connection homologation, and
an actual Google OAuth callback test. No live provider call or database
provisioning is performed by these adapters.
