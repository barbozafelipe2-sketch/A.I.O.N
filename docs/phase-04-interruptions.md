# F04 recovery rehearsal · 2026-12-13

Test scope is the local PostgreSQL queue. Linux child processes run the chat
executor with an isolated filesystem journal, simulated transport and a fake
provider. A parent kills the worker process group only after observing the
specific barrier. No external provider or hosted database is needed.

| Case | Barrier | Expected result after restart |
| --- | --- | --- |
| CR01 | Task transaction before commit | Rollback, then one admission on replay |
| CR02 | Task commit before publication | Existing task picked up |
| CR03 | Transport accepted before SQL acknowledgement | Same event ID redelivered |
| CR04 | Claim before cost reservation | Resume the prepared step |
| CR05 | Reservation before independent intent | Release proven unspent hold and block |
| CR06 | Intent before dispatch permit | Release proven unspent hold and block |
| CR07 | Simulated call sent before response | Reconcile, retain hold and lock |
| CR08 | Provider response before database checkpoint | Reconcile, retain hold and lock |
| CR09 | Database checkpoint before journal receipt and delivery | Recover from staged result |
| CR10 | Reply committed before transport acknowledgement | Stale wake, one reply and settlement |

CR08 refers to a received provider response. The durable journal receipt in
this executor is written after the SQL checkpoint. CR10 tests duplicate
suppression, not repair of a lost transport acknowledgement. CR07 and CR08
must never auto-retry or report completion. Do not manually clear the brain
lock or release funds on ambiguous dispatch. The test isolates each case's
lock table and removes only its disposable schema after checking the lock.

The budget fixture quotes 100 micro-USD and settles 20 simulated micro-USD on
success. Assertions cover actual mock call count, reply count, ledger rows,
daily bucket balance, held reservations and global lock state. Two worker-only
test definitions are skipped by the parent in the combined run. They execute
in child processes that are deliberately killed.

## Offline rehearsal

The creator closes its database pool before a future ONCE slot. A worker with
a separate pool invokes the same bounded tick as the Netlify function.
The test rolls back only the fixture cursor and concurrently replays 20 claims.
A third pool checks two verified audit missions, one occurrence, one count
result, three completion events, zero provider operations and zero charges.

This is not T13 certification. The timer is local. Hosted proof still requires
an authorized private published environment, true scheduler invocations with
all clients closed, retrieval from another device, deployment SHA and timestamps,
event and result IDs, journal and ledger evidence, and a delivery screenshot.
No flags are changed by these tests. Real model availability and pricing must
be verified separately. The 26 acceptance cases and 24-hour idle test remain
separate from this matrix.

Run with AION_AUTH_DB_TEST=1 only against the disposable migrated aion_ci
database configured in CI. Use vitest run --no-file-parallelism with
tests/integration/vigia-interruptions.test.ts and tests/integration/vigia-offline.test.ts.
