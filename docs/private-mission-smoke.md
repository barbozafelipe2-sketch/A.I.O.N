# Private mission smoke, without infrastructure or credits

Use Node.js 22 or newer and local PostgreSQL executables (`initdb`, `pg_ctl`,
`createdb`) on PATH. Install locked dependencies with `npm ci`, then run:

```bash
bash tests/integration/run-local-mission-proof.sh
```

This starts a fresh real PostgreSQL cluster bound to loopback with a generated
password, migrates it, and exercises the deterministic mission fixtures. It
ignores an inherited database URL and removes its temporary cluster at exit.
It does not use Netlify, Google sign-in, a model or an external worker.

For the separate browser smoke, make Playwright and Chromium available and add
`--with-browser`. The test uses the normal Playwright installation by default;
you may supply an installed module path through `AION_TEST_PLAYWRIGHT_PACKAGE`
and a Chromium executable through `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`. This
runs real Chromium against synthetic session and HTTP fixtures, not an
end-to-end proof of hosted login or a deployed worker. A missing browser fails
the requested browser smoke instead of silently recording a pass.

In the browser fixture, an authenticated user can refresh the recent proof
list explicitly without leaving the selected proof. Neither viewing nor
refreshing starts another mission, and there is no background polling.
