# F02 2/5 — private resumable uploads

The existing SQL schema and frozen Netlify Blobs dependency are reused.
The authenticated API reserves a declared aggregate size against the owner
quota, selects an explicitly configured part size, and binds each part's
hash in SQL before storage I/O. Same hash retries are idempotent; conflicting
hashes cannot replace a part. Finalization verifies all bytes and streaming
UTF-8, including multibyte characters across chunks, before publishing one
immutable READY artifact. No public blob key is accepted or returned.
Private text downloads stream verified parts. Unsupported attachments are
stored but quarantined, not interpreted or served. No malware scanning,
parsers or physical garbage collection is claimed. Quota conservatively
includes abandoned bytes until a verified cleanup mechanism is implemented.

Production routes require authenticated owner, CSRF for mutations, and
AION_PRIVATE_STORAGE_ENABLED=1 plus AION_BLOBS_HOMOLOGATED=1 and positive
AION_UPLOAD_PART_BYTES, AION_UPLOAD_MAX_BYTES, AION_STORAGE_QUOTA_BYTES,
AION_UPLOAD_TTL_SECONDS. These values must be based on live capacity and
credit limits, not the reference context window. None are activated here.
Chat admission has a default-off stored-text reference option, exercised
only in test until the context builder/worker can consume the original
manifest in package 3/5. No new live call, deployment, or paid resource.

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
