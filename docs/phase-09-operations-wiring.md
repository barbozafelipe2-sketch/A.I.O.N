# Fase 09 — ligação de métricas, alertas e limites proativos (ponto 8)

Implementação na main dos módulos que existiam só como proposta auditada
na branch `blocos-fase-09` (F09-002/F09-003/F09-005), adaptados ao layout
atual (`src/server/operations/`):

- `proactive-guard.ts` — decisão pura de proatividade (dedupe, relevância,
  aprovação, suborçamento fail-closed, janela silenciosa). Não entrega.
- `operational-alerts.ts` — ponte métricas → guard: recebe o resumo de
  `mission-metrics.ts` e os limites explícitos do operador e produz
  candidatos de alerta (custo confirmado, falhas, p95, tentativas
  incertas). Total de custo desconhecido nunca vira alerta inventado.
- `backup-manifest.ts` — contrato do manifesto de backup (Postgres, Blobs
  e diário) e do plano de restauração ordenado e com bloqueio seletivo;
  é a base do serviço de backup (`backup-service.ts`).

Quem entrega é o serviço de notificações in-app (Fase 08/09): só vereditos
DELIVER do guard viram notificação persistida, com a mesma dedupe key.

Provas locais: `tests/contracts/proactive-guard.test.ts`,
`tests/contracts/backup-manifest.test.ts` (inclui as regressões da
auditoria A-02/A-03/A-05) e `tests/contracts/operational-alerts.test.ts`.
Prova hospedada, scheduler real e restauração executada seguem NÃO
TESTADOS — ver `phase-09-briefing-restore.md` e o serviço de backup.


### Optional Web Push (consented device)

The normal owner maintenance sweep processes at most three eligible unread notification/device pairs, subject to the existing lane's time budget. It sends only a generic inbox prompt to an explicitly registered device. The 24-hour candidate horizon avoids silently losing still-unread notifications during rotated maintenance lanes; a claim still occurs once per exact pair. It never sends notification title, body, link, user identifier or category to the push service and does not consume the in-app result. Each notification/device delivery is durably claimed once. A crash, timeout or uncertain provider response is not retried; accepted means provider HTTP acceptance, not user receipt. Device registration is tied to the active authenticated session, revocable, and expires; logout or identity rotation stops delivery. Existing in-app preferences continue to determine which notifications are created.

Production availability requires configured VAPID P-256 signing credentials and encrypted endpoint key, HTTPS/PWA, service worker and explicit device/owner opt-in; AION_WEB_PUSH_ENABLED=0 disables it. Only the exact FCM and Apple Web Push origin/path forms are permitted; other endpoints fail closed. No credential generation is done by the application. No service/provider has been tested live; prove supported-browser permission, generic payload-free delivery, expiration and revocation before release. See [RFC 8292](https://www.rfc-editor.org/rfc/rfc8292) and [Apple Web Push documentation](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers).

### Recoverable private backup capsule (local contract)

`private-backup-capsule.ts` captures actual bounded bytes from an approved
owner-scoped coordinated source, seals each chunk and the final manifest
with AES-256-GCM (including archive/chunk identity as AAD), and only then
publishes the immutable final manifest. Failed captures have no completed
manifest; staged immutable orphan cleanup is not implemented. Restore verifies
the owner's exact plan digest, all encrypted chunks and the trusted manifest
anchor before reserving a positively attested empty isolated target. A durable,
atomic, revocable permit is consumed before writes. Each restored chunk is
read back and checked; incomplete staging aborts. Success remains quarantined
with dispatch off; journal bytes are never replayed by this executor.

This is the byte-level contract, not a hosted Postgres, Blobs or journal
adapter. A coordinated cutoff, a schema-specific export allowlist excluding
sessions/credentials, immutable private storage, isolated transactional staging,
a durable permit/fence store and journal reconciliation still require actual
provider wiring and explicit proof. No retention policy, scheduler, keys,
hosted archive or restore was activated. The old metadata-only HTTP route now
fails closed rather than returning inventories as successful backups.

### Hosted adapter for an isolated recovery drill

scripts/private-recovery.mjs uses the existing encrypted capsule. Run from the repository with installed dependencies and Node 24. Use a dedicated operator host, restrictive umask and an absolute, private, durable volume outside the application. No HTTP endpoint. Do not schedule against a live writer.

**Capture**

- Set AION_DR_ARCHIVE to the private mount and AION_DR_KEY_HEX to an independently escrowed random 32-byte hex key. Set AION_DR_DATABASE_URL to a direct TLS PostgreSQL URL without query parameters (trusted CA), AION_DR_SITE and AION_DR_OWNER to source UUIDs and AION_DR_TOKEN to the source Netlify credential. Never include secrets in argv or logs.
- Drain all writers including external workers, uploads and journal producers first. Only then set AION_DR_FREEZE=WRITERS_DRAINED. The operator attests this freeze. The script takes SHARE locks on the selected tables NOWAIT, blocking writes during two complete comparisons. There is no distributed transaction with Blobs. Use a maintenance window and a dedicated single-owner site. Require full owner visibility without RLS filtering.
- Run `node --experimental-transform-types scripts/private-recovery.mjs capture`. Save successful stdout separately as a protected trusted anchor. Failed captures are invalid. Preserve the archive on independent immutable storage. Restore normal operations after closing the freeze.
- Scope is owner rows in projects, conversations, messages, message_segments, memories, memory_sources, artifacts, artifact_versions, operations, operation_attempts and cost_ledger. Object bytes come from the owner prefix, including unreferenced parts. Journal records are hash-verified and normalized to JSON. An operation outside the export aborts the entire capture. Limit 16 MiB including framing. This is not a cluster dump. No DDL, credentials, sessions, executable queue, application configuration, object metadata or automatic retention.

**Restore**

- Create a disposable, private Netlify site with no deployment, workers or readers. Create an empty separate PostgreSQL database named aion_dr_ followed by the lower-case destination site UUID without hyphens. Use credentials limited to those destinations. Replace AION_DR_TOKEN and AION_DR_DATABASE_URL, set AION_DR_ISOLATED_SITE to the target UUID. Keep archive and key unchanged. No source write access.
- Copy the trusted anchor to plan.json, adding targetId (destination UUID) and expiresMs (epoch milliseconds within the next hour). Run `node --experimental-transform-types scripts/private-recovery.mjs plan plan.json`. Independently verify owner, source, cutoff, anchor, isolated destination and digest. Only after approval, the authorized custodian creates an exclusive empty file under AION_DR_ARCHIVE/permits named exactly that digest. Revoke by removing the unconsumed file. Protect permits and spent records on a single filesystem with atomic rename and exclusive create.
- Run `node --experimental-transform-types scripts/private-recovery.mjs restore plan.json DIGEST` replacing DIGEST with the approved hash. A failed restore may consume the permit. Never clear spent records. Inspect quarantine.receipt before deciding whether a lost commit response succeeded. Inspect isolated stores for orphan bytes after crashes or failed cleanup. No automatic retry or production promotion.
- The quarantine schema retains each source row as PostgreSQL JSON keyed by its original UUID. The isolated stores aion-dr-files-SNAPSHOT and aion-dr-journal-SNAPSHOT preserve the object keys. Compare inventory hashes and operation IDs. Manually reconcile outstanding intents, late receipts and costs before any future conversion to live tables. No replay or live database replacement.

**Pending drills** — empty stores, malformed journal, foreign owner, concurrent mutation, oversize capsule, corrupted archive, wrong key, expired/revoked/duplicate approval, nonempty target, dropped connection during commit, missing blob, restored byte comparison and zero external dispatch. No hosted run or production promotion established by this change.

### Verificação local sem restaurar

Em Node 24, o operador pode usar `node scripts/private-recovery.mjs verify PLANO.json` com o arquivo privado da cápsula e a chave já autorizada. Essa opção lê apenas o arquivo local: compara a âncora confiável, autentica manifestos e todos os chunks, devolve contagens e digest, não aguarda permissão de restauração, não toca o alvo nem replaya o diário. A verificação não autoriza restaurar, não certifica o banco recuperado e não abre o despacho.

## Closure pass (Fase 09 — código na main)

The remaining code gaps were closed on main:

- **Real capture ports** — `src/server/operations/backup-capture.ts`: Postgres catalog facts (`pg_class`/`pg_total_relation_size`), the private-objects Blobs inventory (`aion-private-objects-v1`, prefix `v1/`) and the journal (`listSince(0)`, integrity-verified while reading) now feed `createBackupService` on the hosted path; `composeHostedCapturePorts` is the single composition. Captures remain metadata-level digests; byte-level capture of owner data stays with the DR capsule (`private-backup-capsule.ts` / `scripts/private-recovery.mjs`).
- **Durable manifest store** — `src/server/operations/backup-manifest-store.ts`: `BlobsManifestStore` over the dedicated `aion-backup-manifests-v1` store implements the `ManifestStore` port plus the catalog surface retention needs (`listSnapshots`/`remove`). Every read re-validates the manifest shape; corrupt or misaddressed bytes throw `BACKUP_MANIFEST_STORE_CORRUPT`.
- **Retention** — `src/server/operations/backup-retention.ts`: conservative defaults (keep newest 7, never purge younger than 30 days, never leave fewer than 3). `applyRetention` is a dry run unless `purgeEnabled` is passed; the only callers bind it to `AION_BACKUP_RETENTION_PURGE_ENABLED=1` (default OFF).
- **Automation in the existing sweep** — `backup-automation.ts` (`runBackupAutomation`, 24h throttle, `composeHostedBackup`) runs as the `BACKUP_SNAPSHOT` lane of `netlify/functions/routine-sweep.ts` behind `AION_BACKUP_SNAPSHOT_ENABLED=1` (default OFF). No second scheduler exists. A snapshot with problems fails the lane and stores nothing.
- **Restore verification harness** — `src/server/operations/restore-verification.ts`: `runRestoreVerification` re-captures an isolated target through the same ports, reconciles it against a manifest and derives the gated plan; `sound` requires plan ready AND reconciliation clean. Executing the hosted drill is homologation (plano de conclusão, blocos 4/5 e 5/5) and remains NOT TESTED.
- **Metrics reader + owner endpoints** — `metrics-reader.ts` feeds the projection from the durable pool (tokens are null: no persisted per-attempt source; UNCERTAIN attempts and incomplete coverage report unknown, never zero). `GET /api/v1/operations/metrics` and `GET /api/v1/operations/alerts` (read-only; limits from `AION_OPS_*`, unset disables the alert) complete the endpoint side; `POST /api/v1/operations/backup` now runs the same automation pass (session + origin + CSRF), and `GET` returns the latest manifest. The `OPS_ALERTS` sweep lane (`AION_OPS_ALERTS_ENABLED=1`, default OFF) is the only delivery path, through `deliverOperationalAlerts` with dedupe state read from persisted notifications.
- **Env surface** — `.env.example` documents `AION_BACKUP_ENABLED`, `AION_BACKUP_SNAPSHOT_ENABLED`, `AION_BACKUP_RETENTION_PURGE_ENABLED`, `AION_OPS_ALERTS_ENABLED` and the `AION_OPS_*` limits.

Still blocked on the owner (unchanged): choosing/activating the hosted flags, the hosted backup/restore proof, and production enablement. Scheduling ownership is resolved: the Netlify scheduled sweep is the mechanism in use; T11/T12 remains an alternative only if the owner reopens it.

### Cadeia privada: prova local, não restauração hospedada

`node scripts/private-recovery.mjs verify-chain ARQUIVO-DE-ANCORA.json` verifica localmente
o escopo, a raiz selada, os manifestos, todos os chunks e a consistência dos
totais de uma cadeia. Usa somente o diretório privado e a chave do arquivo
configurados para o operador; não abre conexão com Postgres ou Blobs do site,
não consome autorização de restore e não valida destino ou retomada.
A âncora precisa ter sido preservada de forma independente.
O restore de cadeia verifica o arquivo antes de reservar o alvo e volta a
validar os bytes conforme grava em quarentena, sem guardar o backup inteiro
descriptografado em memória. A reconciliação e o despacho desligado permanecem.
O CLI de captura/restauração hospedada continua usando a cápsula única;
a cadeia não virou um backup automático nem alterou o limite do exportador.

### Revisão financeira na restauração privada

A projeção `quarantine.pending_review` inclui operações em despacho ou sem
confirmação e reservas `HELD`/`UNCERTAIN`, mesmo com operação terminal ou
ausente. Uma reserva órfã aparece com o ID da operação vazio; revisar o
`reservation_id` no relatório da quarentena. Não reconciliar nem liberar por
inferência. A projeção é só leitura operacional e não muda
`quarantine.receipt.dispatch_enabled=false`; também não é prova de restauração
hospedada ou de RPO/RTO.


## Hosted encrypted capture and restore drill (item 13)

The inventory manifest remains explicitly **not a recoverable backup**. In
production the existing scheduled sweep now runs inventory capture by default
(explicit `AION_BACKUP_ENABLED=0` or `AION_BACKUP_SNAPSHOT_ENABLED=0` opts out),
independently of the general routines switch. Actual byte-level off-site
backup only composes when all of the following are set on the source
Functions runtime:

- `SITE_ID` (Netlify supplies the real source site UUID);
- `AION_DR_ARCHIVE_SITE_ID` (a different private, dedicated archive site UUID,
  independently administered; the application does not provision it);
- `AION_DR_ARCHIVE_TOKEN` (server-only credential authorized to create/read
  immutable archive objects on that separate site);
- `AION_DR_KEY_HEX` (independently escrowed 32-byte AES key, 64 hex characters).
  `AION_PRIVATE_BACKUP_ENABLED=0` is an explicit opt-out.

The dedicated backup lane resolves the authenticated configured owner, takes a
session advisory fence, briefly locks the controls and allowlisted relations
without waiting behind live writers, and skips active leases or dispatching
operations. The source is read twice with bounded time and compared, including
all paginated owner blobs and independent journal entries. It never updates the
dispatch switch. It releases database locks **before** archive upload. The
existing encrypted capsule seals the actual allowlisted PostgreSQL rows, blob
bytes and journal; it writes immutable chunks and manifest/index to
`aion-private-backup-capsules-v1` on the distinct archive site. Only after
full read-back verification does it publish a keyed-authenticated daily
anchor in `aion-private-backup-anchors-v1`. A timeout or inconsistent source
is not a completed backup; partial immutable objects may remain orphaned.
One verified anchor per UTC day, 16 MiB bounded capsule, no automatic archive
purge, no automatic restore or production replacement. Large or busy sites
need the dedicated operator process/longer maintenance window and larger
chain capture; this is not a PostgreSQL cluster dump.

Authenticated GET `/api/v1/operations/backup` returns inventory and byte-archive
status separately. GET with `?verify=1` reads and verifies the anchored archive
without restoring. POST (session/origin/CSRF) attempts the same daily capture.
A `VERIFIED_ARCHIVE` result means exact sealed bytes read back successfully,
not a restored database or disaster recovery homologation.

For an isolated drill, preserve the verified `recoverable.latest` anchor in
independent custodian storage. On the dedicated Node 24 operator host set
`AION_DR_ARCHIVE` to the local private directory for permits/spent records,
`AION_DR_ARCHIVE_SITE_ID` and a **read-only** `AION_DR_ARCHIVE_TOKEN` for the
archive site, and the escrowed `AION_DR_KEY_HEX`. Run
`node scripts/private-recovery.mjs verify-capsule ANCHOR.json` first.
The operator still needs a separate empty PostgreSQL database named
`aion_dr_<target_site_uuid_without_hyphens>`, private empty target site,
`AION_DR_ISOLATED_SITE`, target-only `AION_DR_DATABASE_URL` and `AION_DR_TOKEN`,
and independent source-only `AION_DR_SOURCE_READ_TOKEN` for the revocation
tail; drain source writers and set `AION_DR_FREEZE=WRITERS_DRAINED` for the
restore drill. Remove totalBytes/chunkCount from the anchor when constructing
the exact versioned restore plan, add targetId/expiresMs, and use the existing
one-use approved digest/permit workflow. No backup archive write is possible
from hosted-read mode in the operator script. Quarantine verifies rows/objects
and revocations with dispatch disabled; unresolved operation costs are
reviewed, never replayed. No live archive configuration, capture, restore or
proof has been executed in this revision.
