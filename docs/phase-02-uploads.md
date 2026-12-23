# F02 2/5 — private resumable uploads

The existing SQL schema and frozen Netlify Blobs dependency are reused.
The authenticated API reserves a declared aggregate size against the owner
quota, selects a bounded part size, and binds each part's
hash in SQL before storage I/O. Same hash retries are idempotent; conflicting
hashes cannot replace a part. Finalization verifies all bytes and streaming
UTF-8, including multibyte characters across chunks, before publishing one
immutable READY artifact. No public blob key is accepted or returned.
Private text downloads stream verified parts. Unsupported attachments are
stored but quarantined, not interpreted or served. No malware scanning,
parsers or physical garbage collection is claimed. Quota conservatively
includes abandoned bytes until a verified cleanup mechanism is implemented.

Production routes require authenticated owner, CSRF for mutations and actual
Netlify Blobs + PostgreSQL access. Private storage, library, file sources,
stored text and document preview default to enabled in production; explicit
feature opt-outs are honored. The previous BLOB homologation switch is no
longer a runtime prerequisite. These are technical storage limits, not a
financial ceiling. Defaults (all can be overridden by valid positive values):

- `AION_UPLOAD_PART_BYTES`: 1 MiB (maximum 4 MiB per binary request)
- `AION_UPLOAD_MAX_BYTES`: 20 MiB (at most 256 parts per upload)
- `AION_STORAGE_QUOTA_BYTES`: 512 MiB per owner
- `AION_UPLOAD_TTL_SECONDS`: 86,400 seconds (24h before abandoned-upload cleanup)

Do not lower the part size below any extant manifest while uploads or reads
remain outstanding. The upload storage quota is released only after actual
verified deletion of eligible abandoned parts, never by deleting active files.
Storage acceptance is not document parsing: preview and codec limits remain
smaller for safety and supported MIME types. Production needs Node 24+, active
owner PostgreSQL migrations and private Blobs access. No hosted credentials,
provider calls, costs or deployment have been validated by this change.

The dedicated document production and chat export consumers run under the
existing scheduled sweep independently of general routine automation. They
retain canonical receipt keys, immutable version-scoped inputs and bounded
checkpoint/attempt processing, so the completed file is not duplicated.
Stored text chunking and response continuation default on in production, with
existing checkpoint and execution limits intact.

Mission artifact execution now advances at most eight production steps at a
time. The existing mission reconciliation worker continues only deterministic
local artifacts under the same operation ID, source hashes, plan, project,
reservation and live cancellation/deadline checks. A partial document is not
announced as delivered; the existing final artifact verification and
settlement still apply. No provider/model call is repeated in this recovery.

## Texto integral com uma pergunta própria
O chat principal pode enviar um artefato READY CHAT_TEXT com uma pergunta
separada de até 600 bytes (`storedTextQuestion`). O aceite inclui a pergunta
no hash de idempotência; uma regeneração conserva a pergunta original.
O worker existente usa o texto como evidência não confiável, não como uma
instrução, e mantém a pergunta em MAP, REDUCE e ANSWER. As ferramentas e
roteamento automático para missões não são oferecidos nesse modo de análise.
O processamento de textos grandes usa os checkpoints e o orçamento existentes
quando auto-chunk estiver autorizado. Digest final não garante retenção
semântica perfeita. Não há nova fila nem alteração de limites da infraestrutura.

Na revisão de PDF/DOCX/XLSX/PPTX (somente formatos já habilitados e extraíveis),
o usuário pode criar uma cópia integral TXT privada com até 512 KiB. O envio
é uma ação separada, não automática. A cópia tem sua própria vida útil e
consumo de armazenamento; imagens, OCR e apresentação visual não são
preservados. Os limites de extração/armazenamento existentes permanecem.
Não confundir cobertura de testes com homologação do armazenamento em produção.

### Project-scoped upload and chat attachments

The upload lifecycle also accepts an explicit `projectId` query parameter.
Creation writes that project into the artifact row in the same transaction;
status, part, completion and cancellation look up the owner and the exact
active project. Account uploads remain separate. Project chat can attach a
verified bounded CHAT_TEXT source; ordinary attachment files remain private
unless explicitly extracted into a verified text source. Library list, text
preview and download preserve owner/project scope. A library text preview
may read a permitted plain-text attachment without turning it into a chat
source. Stored primary-text composition and account comparison are not
enabled in project chat by this change. The existing file and owner quotas
still apply. Integration fixtures cover same-project success and denial for
account, sibling, other owner and archived project; live Blobs and deployed
access remain to be verified.
