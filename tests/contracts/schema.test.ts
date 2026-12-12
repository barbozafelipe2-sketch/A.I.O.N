import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static contract checks over the generated migration (F01-T01/T02 support).
 * The migration APPLY test needs Postgres and runs in CI
 * (.github/workflows/ci.yml, migration-test job); here we pin the shape the
 * blueprint demands so a schema regression fails locally too.
 */

const migrationDir = new URL("../../db/migrations/", import.meta.url);
const sql = readdirSync(migrationDir)
  .filter((f) => f.endsWith(".sql"))
  .map((f) => readFileSync(new URL(f, migrationDir), "utf8"))
  .join("\n");

const CORE_TABLES = [
  "users", "sessions", "auth_flows", "system_controls", "conversations",
  "messages", "tasks", "steps", "operations", "operation_attempts",
  "approvals", "approval_dispatches", "budget_buckets", "budget_reservations",
  "cost_ledger", "audit_events", "oauth_credentials", "outbox", "checkpoints",
];

describe("migration contract (cap. 20.6.2)", () => {
  it("creates every core table", () => {
    for (const table of CORE_TABLES) {
      expect(sql, `missing table ${table}`).toContain(`CREATE TABLE "${table}"`);
    }
  });

  it("identity is unique by (issuer, sub) and session tokens are unique hashes", () => {
    expect(sql).toContain('"users_issuer_sub_unique"');
    expect(sql).toContain('"sessions_token_hash_unique"');
    expect(sql).toContain('"auth_flows_state_hash_unique"');
  });

  it("money/idempotency uniques exist", () => {
    expect(sql).toContain('"cost_ledger_event_key_unique"');
    expect(sql).toContain('"budget_buckets_unique"');
    expect(sql).toContain('ON "budget_buckets" USING btree ("user_id","scope","bucket_key")');
    expect(sql).toContain('"operations_user_correlation_unique"');
    expect(sql).toContain('"operation_attempts_unique"');
    expect(sql).toContain('ON "operation_attempts" USING btree ("operation_id","attempt_no")');
  });

  it("one MAIN conversation per user via partial unique index", () => {
    expect(sql).toContain("conversations_one_main_per_user");
    expect(sql).toContain("WHERE kind = 'MAIN'");
  });

  it("oauth_credentials stores ciphertext only (no plaintext token columns)", () => {
    expect(sql).toContain('"ciphertext" text NOT NULL');
    expect(sql).toContain('"key_version" text NOT NULL');
    expect(sql).not.toMatch(/"access_token" text/);
    expect(sql).not.toMatch(/"refresh_token" text/);
  });

  it("dispatch defaults to disabled in system_controls", () => {
    expect(sql).toMatch(/"dispatch_enabled" boolean DEFAULT false NOT NULL/);
  });
});

describe(".env.example hygiene", () => {
  const envExample = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");

  it("contains only fictional values for secret-named variables", () => {
    for (const line of envExample.split("\n")) {
      const match = line.match(/^([A-Z_]*(?:SECRET|TOKEN|KEY)[A-Z_]*)=(.*)$/);
      if (match) {
        expect(match[2], `${match[1]} must be fictional`).toContain("fictional");
      }
    }
  });

  it("declares the full Fase 01 config contract by name", () => {
    for (const name of [
      "APP_ENV", "APP_ORIGIN", "DATABASE_URL", "OWNER_GOOGLE_SUB",
      "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "SESSION_SECRET",
      "OAUTH_ENCRYPTION_KEYS", "MODEL_BRAIN_ID", "MODEL_CODER_ID",
      "MODEL_IMAGE_ID", "BUDGET_DAILY_LIMIT_MICROUSD",
    ]) {
      expect(envExample).toContain(`${name}=`);
    }
  });
});


describe("native Netlify migration parity", () => {
  it("ships exactly the canonical Drizzle SQL, in the same order", () => {
    const nativeDir = new URL("../../netlify/database/migrations/", import.meta.url);
    const canonical = readdirSync(migrationDir).filter(f => f.endsWith(".sql")).sort();
    const native = readdirSync(nativeDir).filter(f => f.endsWith(".sql")).sort();
    expect(native).toEqual(canonical);
    for (const name of canonical) {
      expect(readFileSync(new URL(name, nativeDir)).equals(
        readFileSync(new URL(name, migrationDir)),
      ), name).toBe(true);
    }
  });
});
