# Phase 04: private hosted pilot procedure

Status: separate project and database provisioned. No pilot deploy or hosted
proof has been recorded. This procedure does not authorize another deploy.

A scheduled function runs automatically only on a published Netlify deploy,
not on a Deploy Preview or branch deploy. Use a separate, access-controlled
Netlify project with its own disposable PostgreSQL database, its own permitted
owner identity, and no production credentials or data. Read-only provider use
and the mission runner are not part of this pilot.

The deployment must have the following Functions-scope configuration, limited
to the isolated project. Keep all production settings unchanged.

- APP_ENV=staging and AION_AUTH_DB_ENABLED=1 in the actual Functions runtime
  context for the isolated site's published deploy, not only in netlify.toml.
- APP_ORIGIN, SESSION_SECRET, OWNER_GOOGLE_SUB, GOOGLE_CLIENT_ID and
  GOOGLE_CLIENT_SECRET belong to the isolated app and its authorized OAuth setup.
- Confirm the actual connection used by the app points to the isolated database.
  DATABASE_URL overrides NETLIFY_DB_URL when both are set. Verify the resulting
  name, marker and applied schema without printing credentials.
- AION_F04_PRIVATE_PILOT_ENABLED=1
- AION_ROUTINE_SWEEP_ENABLED=1 and AION_ROUTINE_WORKER_ENABLED=1
- AION_F04_PILOT_SITE_ID: the isolated project's immutable Netlify SITE_ID
- AION_F04_PILOT_DATABASE_NAME: its disposable database name, matching
  aion_f04_pilot_ followed by 6–24 lowercase alphanumeric characters

An administrator of the disposable database must bind its database-level
aion.f04_pilot_site setting to that same isolated Netlify site ID. Reconnect
the fixture pool after setting it. The gate checks the actual database name,
database marker, Netlify site identity, and owner configuration. It never binds
from the HTTP Host header. The production project is rejected even if a pilot
configuration were copied there. No global capability or token is changed.

Record exact Git SHA and deploy ID. Approve and activate only synthetic
zero-cost history routines through the owner account of the isolated app.
Create a source routine and a condition, plus a small coalescing fixture.
Record IDs and local/UTC expected times, close all app sessions on the device
without revoking the grants, wait through the scheduled function, then return
from a second device. Confirm one occurrence, one receipt and no duplicate on
the next tick. Label simulated outages separately. Use the native 15-minute
schedule, not Run now, for the unattended proof.

Before publishing, confirm that an isolated database administrator can clear
the database marker with no redeploy. The next pilot tick must do no work,
even if ordinary worker flag values are on. This stops new tick work; allow any
already-started tick to finish before cleanup. After revocation, verify the
next native tick created no new occurrences or receipts. Do not delete anything
without separate authorization.

References: [Netlify runtime environment](https://docs.netlify.com/build/functions/environment-variables/)
and [Netlify scheduled functions](https://docs.netlify.com/build/functions/scheduled-functions/).
