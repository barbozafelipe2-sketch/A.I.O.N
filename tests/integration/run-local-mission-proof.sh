#!/usr/bin/env bash
# Fresh real PostgreSQL for deterministic missions, optional browser with synthetic HTTP.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."
browser=false
project_restore=false
for arg in "$@"; do
  case "$arg" in
    --with-browser) browser=true ;;
    --with-project-restore) project_restore=true ;;
    *) echo "Usage: bash tests/integration/run-local-mission-proof.sh [--with-browser] [--with-project-restore]" >&2; exit 2 ;;
  esac
done
if "$project_restore"; then
  for bin in pg_dump pg_restore; do
    command -v "$bin" >/dev/null || { echo "$bin is required for the project restore." >&2; exit 2; }
  done
fi
for bin in node npm initdb pg_ctl createdb; do
  command -v "$bin" >/dev/null || { echo "$bin is required." >&2; exit 2; }
done
[ -d node_modules/pg ] || { echo "Run npm ci from the lockfile before smoke testing." >&2; exit 2; }

# Remove inherited PG targeting before exporting only this disposable connection.
unset DATABASE_URL PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGPASSWORD PGSERVICE PGSERVICEFILE PGSSLMODE PGPASSFILE PGOPTIONS
umask 077
cluster="$(mktemp -d "${TMPDIR:-/tmp}/aion-mission-smoke-XXXXXXXX")"
cleanup() {
  pg_ctl -D "$cluster/data" -m fast -w stop >/dev/null 2>&1 || true
  rm -rf -- "$cluster"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

port="$(node --input-type=module -e '
  import {createServer} from "node:net";
  const server=createServer();
  server.listen(0,"127.0.0.1",()=>{console.log(server.address().port);server.close();});
')"
PGPASSWORD="$(node --input-type=module -e 'import {randomBytes} from "node:crypto";console.log(randomBytes(24).toString("hex"));')"
export PGPASSWORD
printf '%s\n' "$PGPASSWORD" > "$cluster/password"
initdb -D "$cluster/data" -U postgres -A scram-sha-256 --pwfile="$cluster/password" --no-locale --encoding=UTF8 >/dev/null
rm -- "$cluster/password"
# Abort if startup cannot bind; migration never connects to a pre-existing server.
pg_ctl -D "$cluster/data" -l "$cluster/postgres.log" -o "-h 127.0.0.1 -p $port -c unix_socket_directories='' -c dynamic_shared_memory_type=mmap -c shared_memory_type=mmap -c huge_pages=off" -w start
createdb -h 127.0.0.1 -p "$port" -U postgres aion_mission_smoke

echo "Mode: REAL local PostgreSQL; deterministic mission/source fixtures; no OAuth, models, or hosted effects."
export DATABASE_URL="postgres://postgres:${PGPASSWORD}@127.0.0.1:${port}/aion_mission_smoke"
export AION_AUTH_DB_TEST=1
npm run db:migrate
npm exec -- vitest run --no-file-parallelism tests/integration/phase02-durable.test.ts tests/integration/phase02-golden-local.test.ts
if "$project_restore"; then
  echo "Mode: REAL local PostgreSQL logical backup/restore; synthetic project data and HTTP session."
  AION_PROJECT_RESTORE_FIXTURE=1 npm exec -- vitest run --no-file-parallelism tests/integration/project-history-restore.test.ts
fi
# Use a separate database on the same verified disposable cluster.
createdb -h 127.0.0.1 -p "$port" -U postgres aion_briefing_fixture
(
  export DATABASE_URL="postgres://postgres:${PGPASSWORD}@127.0.0.1:${port}/aion_briefing_fixture"
  npm run db:migrate
  AION_BRIEFING_PG_TEST=1 npm exec -- vitest run --no-file-parallelism tests/integration/daily-briefing-delivery.test.ts
)
if "$browser"; then
  echo "Mode: REAL local Chromium; synthetic session and HTTP responses; not hosted end-to-end."
  node --test tests/integration/project-pane-browser.test.mjs
else
  echo "Chromium skipped; use --with-browser for separate synthetic UI smoke."
fi
