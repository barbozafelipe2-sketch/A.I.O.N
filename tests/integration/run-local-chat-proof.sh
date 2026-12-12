#!/usr/bin/env bash
# Node 22+, PostgreSQL executables on PATH, pg installed from package-lock.json.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."
cluster="$(mktemp -d /tmp/aion-f02-XXXXXXXX)"
cleanup() {
  pg_ctl -D "$cluster/data" -m fast -w stop >/dev/null 2>&1 || true
  rm -rf -- "$cluster"
}
trap cleanup EXIT
umask 077
PGPASSWORD="$(node --input-type=module -e 'import {randomBytes} from "node:crypto"; console.log(randomBytes(24).toString("hex"));')"
export PGPASSWORD
printf '%s\n' "$PGPASSWORD" > "$cluster/password"
initdb -D "$cluster/data" -U postgres -A scram-sha-256 --pwfile="$cluster/password" --no-locale --encoding=UTF8 >/dev/null
rm -- "$cluster/password"
pg_ctl -D "$cluster/data" -l "$cluster/postgres.log" -o "-c listen_addresses=127.0.0.1 -c unix_socket_directories='' -p 55472 -c dynamic_shared_memory_type=mmap -c shared_memory_type=mmap -c huge_pages=off" -w start
node --input-type=module -e '
  import pg from "pg";
  const client = new pg.Client({ host: "127.0.0.1", port: 55472, user: "postgres", database: "postgres" });
  await client.connect();
  try { await client.query("CREATE DATABASE aion_local_test"); } finally { await client.end(); }
'
node --import tsx --test "${1:-tests/integration/local-chat-proof.test.mjs}"
