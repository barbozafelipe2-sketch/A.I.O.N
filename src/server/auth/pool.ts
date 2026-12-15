import pg from "pg";
import { randomUUID } from "node:crypto";
import { logEvent } from "../observability/log.js";
import type { AuthPool } from "./identity.js";

/** Netlify Database supplies NETLIFY_DB_URL to Functions. No provisioning. */
export function makeAuthPool(connectionString: string): AuthPool {
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) throw new Error("AUTH_DB_URL_INVALID");
  // Pin TLS certificate verification rather than accepting URL overrides.
  const allowedOptions = new Set(["application_name", "connect_timeout"]);
  // Do not let URI query options override the pinned host, database, user,
  // TLS configuration, session search_path or driver timeout settings.
  for (const option of [...url.searchParams.keys()]) {
    if (!allowedOptions.has(option)) url.searchParams.delete(option);
  }
  url.searchParams.delete("connect_timeout");
  const { Pool } = pg as {
    Pool: new (options: {connectionString: string; ssl: {rejectUnauthorized: boolean};
      max: number; connectionTimeoutMillis: number; idleTimeoutMillis: number;
      statement_timeout: number; query_timeout: number}) => AuthPool & {on(event: string, listener: () => void): void};
  };
  const pool = new Pool({connectionString: url.toString(), ssl:{rejectUnauthorized:true},
    max:2, connectionTimeoutMillis:5000, idleTimeoutMillis:10000, statement_timeout:8000, query_timeout:9000});
  // pg emits idle socket failures outside any request. Never log the error,
  // its driver message, or the connection data even when diagnostics are enabled.
  pool.on("error", () => logEvent({requestId:randomUUID(),event:"auth.pool.error",
    outcome:"error",errorCode:"AUTH_DB_IDLE_CLIENT_ERROR"}));
  return pool;
}
