# Phase 03: Main Chat isolation before project chat

Main Chat remains unscoped (`project_id IS NULL`). It does not display or feed
project messages to the model, and revisions in another scope cannot supersede
its history. The hosted chat worker and local fixture worker are still Main
Chat only.

Project chat admission is now implemented in the admission service: a
`projectId` is accepted only for an owned ACTIVE project, verified inside the
admission transaction; the message and its task carry the project scope, the
stored-text manifest resolves inside that same scope, and anything else is a
plain NOT_FOUND — a project turn never silently falls back to Main Chat.
Revisions inherit the scope of the message they target. The content, segment
and task HTTP reads in the chat function remain Main-scoped on purpose; the
project read surface is the dedicated project-history route below.

The internal context builder supports an explicit project context only when the
source belongs to an active project owned by the authenticated user in the
selected conversation. Historical and continuation messages match that exact
project, and historical file recovery reopens project files only through the
project-scoped opener.

## Read-only project history (off by default)

`GET /api/v1/projects/:id/chat/history?limit=25&cursor=…` requires both
`AION_PROJECTS_ENABLED=1` and `AION_PROJECT_HISTORY_ENABLED=1`, an authenticated
session, and an active project owned by that active account. The page query
rechecks both lifecycle states in the same database snapshot as the messages,
including cursor requests. Pages are signed against both account and project. The route returns only bounded inline text from the
project-tagged slice. It excludes attachment records, generated segments and
events; it does not admit new messages or run the model.

## Local restore acceptance (synthetic only)

`bash tests/integration/run-local-mission-proof.sh --with-project-restore`
round-trips the disposable database through `pg_dump` and `pg_restore`
into a second database in the same loopback-only cluster. The actual history
handler must give the same project pages and signed cursor before and after
restore, deny another synthetic account, and keep archived rows retained but
inaccessible. This adds local F03 step 9 evidence only. Hosted backups,
production data and Blobs/object storage recovery are not verified.

### Artifact boundary of the restore proof

The optional local restore exercises `UploadService` and `PrivateObjectStore`
with independently copied synthetic bytes behind an in-memory blob driver.
Restored SQL references open only for the correct owner; missing or corrupted
bytes fail the content stream and are never presented as a successful read.
This is not a hosted Blobs restore test and does not restore project assets.

There is no project-artifact content route. The existing `/api/v1/artifacts/:id/content`
handler calls the owner-scoped `openText`; the project-history route explicitly
excludes file-backed entries. The read-only project artifact link/provenance
contract has landed as a service (`src/server/projects/artifact-access.ts`,
with the project-scoped manifest open `UploadService.openProjectText`) and a
flag-gated provenance route (`GET /api/v1/projects/:id/artifacts/:artifactId`,
`AION_PROJECT_CONTEXT_ENABLED`), covered by same-owner and active-project
integration tests. Hosted artifact content routes and retention workflows are
still not considered proven.

## Private reference boundary in chat exports

Project exports do not open Main Chat's external-read receipts. A project
answer carrying an external-read consent marker is inconsistent with the
current admission policy and is not exported. In Main Chat, if the source
has such a marker, the exporter requires the existing verifier to confirm
the exact receipt and current credential; it must not silently export a
text-only substitute. An ordinary project answer without a marker remains
exportable inside its own active project. The worker rechecks the source task,
message version and project after verifying any reference and before writing
the artifact. This does not add external reads to project chat.
