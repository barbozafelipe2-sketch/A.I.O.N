# Phase 04: version storage foundation

F04 §20.9.4 starts with a new routine_versions table. Its composite foreign key
binds the owning user and routine and its unique index permits each positive
version number once per routine. A version preserves specification, hash and
scope snapshot. Canonical hashing and immutability policy will be enforced by
the future controlled writer; the optional opaque approval reference by itself
grants nothing. The migration is additive and does not backfill, rewrite,
enable, or schedule existing routines. Occurrence links and their independent
stable time identity will be a separate reversible change with its own proofs.
