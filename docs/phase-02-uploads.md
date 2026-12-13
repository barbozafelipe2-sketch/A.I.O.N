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
