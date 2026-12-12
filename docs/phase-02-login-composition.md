# Google login composition — Phase 02

Remote identity requires explicit AION_AUTH_DB_ENABLED=1, a migrated PostgreSQL
database (NETLIFY_DB_URL or DATABASE_URL), SESSION_SECRET and owner Google sub
plus the Google client credentials and HTTPS APP_ORIGIN. Never enable on an
unmigrated database or an unverified owner identity. No auto-provisioning.

The existing locked pg driver is a production dependency. TLS verification is
mandatory for the remote pool. Browser-bound OIDC state and safe return paths
prevent cross-browser login callbacks and external redirects. Google identity
upsert and session rotation/issuance are one transaction, with an owner-row
lock and disabled-user rejection. The remote session lookup checks the exact
allowlisted issuer/subject on every request. No model or paid dispatch is
enabled. Remote budget and dispatch endpoints remain unavailable until
their durable adapters are integrated; no in-memory budget can authorize costs.

Required before setting the flag: CI success, create or select an authorized
Netlify Database, run and verify existing Drizzle migrations in the intended
database, set production-only session secret and verified owner sub, check the
Google console redirect URI https://aion-agent.netlify.app/api/auth/google/callback,
then perform real browser OAuth, session reload, logout and deny non-owner.
No production database operation is part of this commit.
