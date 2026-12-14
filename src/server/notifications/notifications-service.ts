import { z } from "zod";
import type { AuthPool } from "../auth/identity.js";
import type { ProactiveKind } from "../operations/proactive-guard.js";
import type { OperationalAlert } from "../operations/operational-alerts.js";

/**
 * In-app notifications (Fase 08 "terminar notificações" + Fase 09
 * alert delivery). This is the channel that exists today: a persisted
 * per-user list the interface reads. Web Push (F08-009) remains gated on
 * the owner's VAPID decision and is NOT faked here.
 *
 * Delivery rule: only guard verdicts of DELIVER become notifications,
 * and the unique (user_id, dedupe_key) index makes re-delivery a no-op —
 * the guard's dedupe and the database agree. Kinds the owner muted in
 * notification preferences are skipped by the caller via `mutedKinds`
 * (ALERT is never muted by this service; the guard already applied the
 * quiet window and the sub-budget).
 */

export const notificationKind = z.enum(["BRIEFING", "ALERT", "SUGGESTION", "MISSION_PROPOSAL"]);

export const createNotificationInput = z
  .object({
    kind: notificationKind,
    dedupeKey: z.string().min(1).max(200),
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().max(2000).nullable().optional(),
    critical: z.boolean().optional(),
  })
  .strict();

export interface Notification {
  id: string;
  kind: ProactiveKind;
  dedupeKey: string;
  title: string;
  body: string | null;
  critical: boolean;
  readAt: string | null;
  createdAt: string;
}

type NotificationRow = {
  id: string;
  kind: ProactiveKind;
  dedupe_key: string;
  title: string;
  body: string | null;
  critical: boolean;
  read_at: Date | null;
  created_at: Date;
};

const columns = "id,kind,dedupe_key,title,body,critical,read_at,created_at";

const mapped = (row: NotificationRow): Notification => ({
  id: row.id,
  kind: row.kind,
  dedupeKey: row.dedupe_key,
  title: row.title,
  body: row.body,
  critical: row.critical,
  readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
  createdAt: new Date(row.created_at).toISOString(),
});

export function notificationsRepository(pool: AuthPool, ownerId: string) {
  const owner = z.string().uuid().parse(ownerId);
  return {
    /** Returns the created notification, or null when the dedupe key already exists. */
    async create(raw: unknown): Promise<Notification | null> {
      const x = createNotificationInput.parse(raw);
      const { rows: [row] } = await pool.query<NotificationRow>(
        "INSERT INTO notifications(user_id,kind,dedupe_key,title,body,critical) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,dedupe_key) DO NOTHING RETURNING " + columns,
        [owner, x.kind, x.dedupeKey, x.title, x.body ?? null, x.critical ?? false],
      );
      return row ? mapped(row) : null;
    },
    async list(raw: { unreadOnly?: boolean; limit?: number } = {}): Promise<Notification[]> {
      const limit = Math.min(Math.max(raw.limit ?? 30, 1), 100);
      const { rows } = await pool.query<NotificationRow>(
        "SELECT " + columns + " FROM notifications WHERE user_id=$1 AND ($2::boolean IS FALSE OR read_at IS NULL) ORDER BY created_at DESC LIMIT $3",
        [owner, raw.unreadOnly ?? false, limit],
      );
      return rows.map(mapped);
    },
    async unreadCount(): Promise<number> {
      const { rows: [row] } = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM notifications WHERE user_id=$1 AND read_at IS NULL",
        [owner],
      );
      return Number(row?.count ?? 0);
    },
    /** Marks one notification read; returns false when it is not the owner's or does not exist. */
    async markRead(notificationId: string): Promise<boolean> {
      const id = z.string().uuid().parse(notificationId);
      const { rows } = await pool.query(
        "UPDATE notifications SET read_at=clock_timestamp() WHERE user_id=$1 AND id=$2 AND read_at IS NULL RETURNING id",
        [owner, id],
      );
      if (rows.length > 0) return true;
      const owned = await pool.query("SELECT id FROM notifications WHERE user_id=$1 AND id=$2", [owner, id]);
      return owned.rows.length > 0; // already read still counts as done
    },
  };
}

/**
 * Persist the DELIVER verdicts of an operational evaluation. Returns how
 * many notifications were actually created (dedupe races collapse to 0).
 */
export async function deliverOperationalAlerts(
  repo: ReturnType<typeof notificationsRepository>,
  alerts: readonly OperationalAlert[],
  mutedKinds: ReadonlySet<ProactiveKind> = new Set(),
): Promise<number> {
  let created = 0;
  for (const alert of alerts) {
    if (alert.decision !== "DELIVER") continue;
    if (mutedKinds.has(alert.candidate.kind)) continue;
    const row = await repo.create({
      kind: alert.candidate.kind,
      dedupeKey: alert.candidate.dedupeKey,
      title: alert.title,
      body: alert.body,
      critical: alert.candidate.critical,
    });
    if (row) created += 1;
  }
  return created;
}
