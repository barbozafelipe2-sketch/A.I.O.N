# Agent 3 — private portability and durable subplans

## Owner-only versioned export

POST /api/v1/memory/export?scope=account&collection=artifact_versions&format=json returns cursor-paged metadata (including current and earlier versions). Authentication, recent reauthentication and same-origin CSRF remain required. Only READY/SUPERSEDED versions of a READY owner artifact with a live project and an available immutable storage representation may be read; no deleted, revoked, staging, foreign or unverified version is substituted.

POST /api/v1/memory/export?scope=account&collection=attachment&artifactId=UUID&versionId=UUID&offset=0&length=2097152
returns at most 2 MiB (206 for a partial response, 200 for a complete file). Follow x-next-offset until empty, keeping artifactId and versionId unchanged. Check Content-Digest for each response and the final SHA-256 against x-artifact-sha256; discard the download if any version, length or digest changes. The artifact hash is the full-object hash, not the range hash. The underlying multipart manifest and each blob's hash and expected byte size are checked; scope is rechecked before returning bytes. Historical versions can be retrieved if their immutable objects still exist. Missing objects are errors, never fabricated or fetched from a current version. The existing produced-artifact size limit remains; multipart uploads can exceed it and are exported in ranges. An oversized or unsupported legacy object requires the operator's approved backup path.

## Mission planner

The persisted DAG remains the source of truth. Continuation sees a stable numbered index of all work nodes (24 per page), with exact keys; it can request another page using {"inspectPage":N}. Repeated inspection without adding work stops with a named review state; adding a new work page resets the inspection frontier. The server verifies tool slots and the entire DAG, never trusting a model's proposed effect arguments. Synthesis uses a hierarchy of at most 16 direct dependencies per aggregation node, preserving original checkpoints and effect receipts. The final completion path still verifies original external receipts and skill authorizations; an aggregate is not independent proof.

The 2 MB stored graph/checkpoint envelope, per-call prompt budget, child-output bounds, and owner budget/deadline remain intentional operational safeguards. This is paginated and hierarchical planning within those safeguards, not unlimited task execution or a claim of hosted validation.

## Integration

Agent 4 should review the immutable object/manifest contract; agent 5 should review UI for cursor/range downloads and the recovery integration. No runtime configuration, migrations, paid calls, or deployment are required by this diff. Tests and hosted verification are separate.
