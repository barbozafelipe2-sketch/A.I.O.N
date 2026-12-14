import { createHash } from "node:crypto";
import { z } from "zod";
import type { AuthPool } from "../auth/identity.js";
import type { AuthSql } from "../auth/postgres.js";
import type { Gate, Job } from "./capabilities.js";

/**
 * Durable Gate for the F07 capability boundaries (image, runner, drive).
 *
 * capabilities.ts defines the discipline — one-use authorization bound to
 * owner, operation, kind, params hash, ceiling and deadline, followed by a
 * reconciliation that records the receipt hash (or its absence) — but no
 * provider existed. This is that provider, on the same audit trail the
 * skill execution gate uses:
 *
 * - authorizeOnce derives the audit event id deterministically from the
 *   operation id, so the insert is the one-use claim: a second call for
 *   the same operation — in this process or any other — inserts nothing
 *   and is denied. The binding itself is stored in safe_metadata.
 * - reconcile appends the outcome to the same trail. A null receipt is
 *   recorded as CAPABILITY_RECONCILE_PENDING: visible for a later
 *   reconciliation pass, never silently dropped and never resubmitted
 *   (runBound owns that rule; this gate only persists it).
 *   Optional db shares the caller's transaction for atomic return paths.
 *
 * Authorization here is not homologation: adapters stay uncomposed until
 * the hosted layer supplies one behind its own homologation flags.
 */
const binding = z.object({
  owner: z.string().uuid(),
  operation: z.string().uuid(),
  kind: z.enum(["image", "runner", "drive"]),
  paramsHash: z.string().regex(/^[a-f0-9]{64}$/),
  ceiling: z.number().int().safe().nonnegative(),
  deadline: z.number().int().safe().positive(),
}).strict();

/** Deterministic audit id for an operation's authorization event. */
export function capabilityAuthorizationId(operation: string): string {
  const hex = createHash("sha256").update("aion:capability:" + operation).digest("hex").slice(0, 32);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function createPostgresCapabilityGate(pool: AuthPool): Gate {
  return {
    async authorizeOnce(raw: { owner: string; operation: string; kind: Job["kind"]; paramsHash: string; ceiling: number; deadline: number }): Promise<boolean> {
      const parsed = binding.safeParse(raw);
      if (!parsed.success) return false;
      const { owner, operation, kind, paramsHash, ceiling, deadline } = parsed.data;
      const remaining = deadline - Date.now();
      if (remaining <= 0 || remaining > 3_600_000) return false;
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO audit_events
           (id, user_id, actor_type, actor_id, event_type, resource_type, resource_id, safe_metadata, occurred_at)
         VALUES ($1, $2, 'SYSTEM', 'capability-gate', 'CAPABILITY_AUTHORIZED', 'CAPABILITY', $3, $4::jsonb, clock_timestamp())
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [capabilityAuthorizationId(operation), owner, operation,
         JSON.stringify({ kind, paramsHash, ceiling, deadline })],
      );
      return rows.length === 1;
    },
    async reconcile(
      operation: string,
      receiptHash: string | null,
      db: AuthSql = pool,
    ): Promise<void> {
      if (!z.string().uuid().safeParse(operation).success) throw Error("CAPABILITY_OPERATION_INVALID");
      if (receiptHash !== null && !/^[a-f0-9]{64}$/.test(receiptHash)) throw Error("CAPABILITY_RECEIPT_INVALID");
      const { rows: [auth] } = await db.query<{ user_id: string | null }>(
        "SELECT user_id FROM audit_events WHERE id = $1 AND event_type = 'CAPABILITY_AUTHORIZED'",
        [capabilityAuthorizationId(operation)],
      );
      await db.query(
        `INSERT INTO audit_events
           (user_id, actor_type, actor_id, event_type, resource_type, resource_id, safe_metadata, occurred_at)
         VALUES ($1, 'SYSTEM', 'capability-gate', $2, 'CAPABILITY', $3, $4::jsonb, clock_timestamp())`,
        [auth?.user_id ?? null,
         receiptHash === null ? "CAPABILITY_RECONCILE_PENDING" : "CAPABILITY_RECONCILED",
         operation,
         JSON.stringify({ receiptHash })],
      );
    },
  };
}
