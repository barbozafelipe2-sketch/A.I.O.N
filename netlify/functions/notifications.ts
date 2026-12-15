import type { Config } from "@netlify/functions";
import { z } from "zod";
import { verifyCsrfToken } from "../../src/server/auth/session.js";
import { fail, newRequestId, ok, requireSession, safeHandler } from "../../src/server/http/handler.js";
import { notificationsRepository } from "../../src/server/notifications/notifications-service.js";

const base = "/api/v1/notifications";

/** GET /api/v1/notifications[?unread=1] and POST /api/v1/notifications/:id/read
 *  (Fases 08/09). In-app channel only — Web Push (F08-009) stays gated on
 *  the owner's VAPID decision. Everything is scoped to the session
 *  principal; there is no cross-user surface. Without the identity
 *  database the endpoint answers 503 instead of faking a list. */
export function createNotificationsHttp({ authenticate = requireSession } = {}) {
  return safeHandler(base, async (req: Request): Promise<Response> => {
    const requestId = newRequestId();
    const url = new URL(req.url);
    const readMatch = url.pathname.match(/^\/api\/v1\/notifications\/([0-9a-f-]{36})\/read$/);
    if (url.pathname !== base && !readMatch) {
      return fail(404, "NOT_FOUND", "notification not found", false, requestId);
    }
    const auth = await authenticate(req, requestId);
    if ("response" in auth) return auth.response;
    const { rt, principal, session } = auth.authed;
    if (!rt.authPool) {
      return fail(503, "NOTIFICATIONS_STORAGE_UNAVAILABLE", "notifications storage unavailable", true, requestId);
    }
    const repo = notificationsRepository(rt.authPool, principal.userId);
    if (req.method === "GET" && url.pathname === base) {
      const keys = [...url.searchParams.keys()];
      if(url.search==="?count=1")return ok({unread:await repo.unreadCount()},requestId,{"cache-control":"private, no-store"});
      if (keys.length>1||keys.some((k) => k !== "unread") || (url.searchParams.get("unread") !== null && url.searchParams.get("unread") !== "1")) {
        return fail(400, "INVALID_QUERY", "notifications query unavailable", false, requestId);
      }
      const unreadOnly = url.searchParams.get("unread") === "1";
      const [items, unread] = await Promise.all([repo.list({ unreadOnly }), repo.unreadCount()]);
      return ok({ items, unread }, requestId);
    }
    if (req.method === "POST" && readMatch) {
      if (
        url.search ||
        req.headers.get("origin") !== url.origin ||
        !rt.config.sessionSecret ||
        !verifyCsrfToken(rt.config.sessionSecret, session.id, req.headers.get("x-csrf-token"))
      ) {
        return fail(403, "CSRF_INVALID", "notifications request unavailable", false, requestId);
      }
      const id = readMatch[1]!;
      if (!z.string().uuid().safeParse(id).success) {
        return fail(404, "NOT_FOUND", "notification not found", false, requestId);
      }
      const done = await repo.markRead(id);
      return done
        ? ok({ id, read: true }, requestId)
        : fail(404, "NOT_FOUND", "notification not found", false, requestId);
    }
    return fail(405, "METHOD_NOT_ALLOWED", "GET or POST required", false, requestId);
  });
}

export default createNotificationsHttp();
export const config: Config = { path: ["/api/v1/notifications", "/api/v1/notifications/:id/read"] };
