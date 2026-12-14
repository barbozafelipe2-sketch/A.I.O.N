# Phase 04 native routine pilot

The app-independent PostgreSQL fixture calls the same `runLocalTick` entry point used by the scheduler, with explicit server-only test options. No browser, external provider, live login, provider cost, new scheduler, or production activation is part of this proof. The Netlify caller is unchanged and neither option is passed there.

| Scenario | Local proof | Remaining gate |
| --- | --- | --- |
| F04-T10 manual action | Twenty concurrent requests persisted one task; routine cursor unchanged. | Hosted journey on the exact deployed revision. |
| F04-T11 condition | Approved threshold baseline continued without firing until verified source observations crossed it. Four local ticks yielded a single result, and another owner's baseline remained unchanged. Expired lease recovery rejects stale completion. | User-authored conditions and approvals; authorized hosted execution without a client open. |
| F04-T12 catch-up | Month-old UTC expired span is recorded once, capped recent eligibility. Explicit local coalescing grouped confirmed nominal slots into one receipt; replay or invalidated coverage could not generate a second success. | Civil catch-up and still-eligible windows beyond the existing bound; authoring controls and private hosted proof. |
| F04-T13 hosted continuity | Not done. Running a function against localhost is not Netlify scheduling evidence. | Authorized isolated Netlify site and database, private owner access, two devices, app closed, compare scheduler/result IDs and timestamps, verify default-off rollback. |

These tests do not close the other Blueprint criteria as a group (including hosted scheduling accuracy, fairness/latency, real circuit and budget transitions, all ten crash points, restore, and 24-hour idle proof).

For the isolated test database, use the CI migrations and fixture configuration, then run `vitest run tests/integration/routine-claim.test.ts tests/integration/routine-local-condition.test.ts`. No production credentials or flags are needed.
