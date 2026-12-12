import { createRequire } from "node:module";
import type { AuthPool } from "./identity.js";

/** Netlify Database supplies NETLIFY_DB_URL to Functions. No provisioning. */
export function makeAuthPool(connectionString: string): AuthPool {
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) throw new Error("AUTH_DB_URL_INVALID");
  // Pin TLS certificate verification rather than accepting URL overrides.
  for (const option of ["sslmode", "ssl", "sslcert", "sslkey", "sslrootcert", "uselibpqcompat"]) url.searchParams.delete(option);
  const { Pool } = createRequire(import.meta.url)("pg") as {
    Pool: new (options: {connectionString: string; ssl: {rejectUnauthorized: boolean};
      max: number; connectionTimeoutMillis: number; idleTimeoutMillis: number;
      statement_timeout: number; query_timeout: number}) => AuthPool & {on(event: string, listener: () => void): void};
  };
  const pool = new Pool({connectionString: url.toString(), ssl:{rejectUnauthorized:true},
    max:2, connectionTimeoutMillis:5000, idleTimeoutMillis:10000, statement_timeout:8000, query_timeout:9000});
  pool.on("error", () => {});
  return pool;
}
