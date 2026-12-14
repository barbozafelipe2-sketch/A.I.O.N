import type { Config } from "@netlify/functions";
import { fail, newRequestId, requireSession, safeHandler } from "../../src/server/http/handler.js";

const base = "/api/v1/operations/backup";

/** Do not publish old metadata inventories as recoverable archives. */
export function createOperationsBackupHttp({ authenticate = requireSession } = {}) {
  return safeHandler(base, async (req: Request): Promise<Response> => {
    const requestId = newRequestId();
    if (new URL(req.url).pathname !== base || process.env.AION_BACKUP_ENABLED !== "1") {
      return fail(404, "NOT_FOUND", "backup not found", false, requestId);
    }
    const auth = await authenticate(req, requestId);
    if ("response" in auth) return auth.response;
    return fail(503, "BACKUP_CAPTURE_UNAVAILABLE", "Recoverable hosted backup is not configured; older inventories are not restorable.", false, requestId);
  });
}

export default createOperationsBackupHttp();
export const config: Config = { path: "/api/v1/operations/backup" };
