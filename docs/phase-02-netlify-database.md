# Phase 02 — Netlify Database activation

The canonical SQL and Drizzle generation journal remain in db/migrations/.
The deployment copies in netlify/database/migrations/ are identical Git blobs.
CI checks that both sets and their exact bytes match. Whenever a new migration
is generated, copy the SQL into the native deployment directory in the same
commit. Do not edit published migration SQL or run two migration managers
against the same database.

## One-time provisioning

1. Confirm the target is the aion-agent project and its database is new/empty.
   If an existing database contains application tables or a Drizzle migration
   journal, stop and reconcile the migration history before a deploy.
2. In Netlify, Data & Storage > Database, choose Create a database manually.
   The existing pg runtime reads the platform-injected NETLIFY_DB_URL; no
   database package upgrade, additional vendor or credential copy is required.
3. Use the minimum available compute ceiling and sleep-on-inactivity policy
   appropriate for testing. Review credit consumption in the team dashboard.
4. Deploy the current main once after CI succeeds. Netlify's native migration
   manager applies the versioned SQL before publication. Do not also execute
   npm run db:migrate against this hosted database: that command remains the
   disposable CI/local Drizzle path.
5. Verify both native migrations completed, database connection details and
   schema including users, sessions, auth_flows and conversation_events.
6. Confirm the Google OAuth redirect URI is
   https://aion-agent.netlify.app/api/auth/google/callback and the owner subject
   matches the actual verified Google ID token. Rotate SESSION_SECRET using a
   cryptographically secure random generator before activation.
7. Enable AION_AUTH_DB_ENABLED=1 only for production Functions, then publish
   the necessary configuration change. Verify owner login, session reload and
   logout. Keep paid dispatch and model calls disabled pending their gates.

The migrations are additive and contain no destructive DDL. A failed migration
must block publication. This preparation does not provision a database or
authenticate a real Google user.

Official references:
- https://docs.netlify.com/build/data-and-storage/netlify-database/tooling/
- https://docs.netlify.com/build/data-and-storage/netlify-database/migrations/
- https://docs.netlify.com/build/data-and-storage/netlify-database/billing-and-usage/
