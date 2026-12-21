import {productionFeature} from "../../src/server/config/production-feature.js";
import {privateBackupStatus,runHostedPrivateBackup} from "../../src/server/operations/hosted-private-backup.js";
import type { Config } from "@netlify/functions";
import type { AuthPool } from "../../src/server/auth/identity.js";
import { verifyCsrfToken } from "../../src/server/auth/session.js";
import { fail, newRequestId, ok, requireSession, safeHandler } from "../../src/server/http/handler.js";
import {
  composeHostedBackup,
  runBackupAutomation,
  type BackupAutomationDeps,
} from "../../src/server/operations/backup-automation.js";

const base = "/api/v1/operations/backup";
const snapshotContract = { kind: "METADATA_INVENTORY", recoverableBackup: false } as const;

/** GET/POST /api/v1/operations/backup (Fase 09).
 *  GET returns the latest stored snapshot manifest; POST triggers one
 *  automation pass (throttled snapshot + retention plan) through the
 *  same composition the sweep lane uses. The route defaults on in production
 *  with explicit opt-out, and without a durable identity pool it
 *  answers 503 — metadata inventories are never published as
 *  recoverable backups, and a capture failure is a 503, not a stored
 *  manifest. POST is an owner mutation: session + origin + CSRF.
 *  Physical retention purge additionally requires
 *  `AION_BACKUP_RETENTION_PURGE_ENABLED=1` (default OFF). */
export function createOperationsBackupHttp({
  authenticate = requireSession,
  compose = composeHostedBackup,
}: {
  authenticate?: typeof requireSession;
  compose?: (pool: AuthPool) => BackupAutomationDeps;
} = {}) {
  return safeHandler(base, async (req: Request): Promise<Response> => {
    const requestId = newRequestId();
    const url = new URL(req.url);
    if (url.pathname !== base || !productionFeature(process.env,"AION_BACKUP_ENABLED")) {
      return fail(404, "NOT_FOUND", "backup not found", false, requestId);
    }
    const auth = await authenticate(req, requestId);
    if ("response" in auth) return auth.response;
    const { rt, session,principal } = auth.authed;
    if (!rt.authPool) {
      return fail(503, "BACKUP_CAPTURE_UNAVAILABLE", "Recoverable hosted backup is not configured.", false, requestId);
    }
    let deps: BackupAutomationDeps;
    try {
      deps = compose(rt.authPool);
    } catch {
      return fail(503, "BACKUP_CAPTURE_UNAVAILABLE", "Recoverable hosted backup is not configured.", false, requestId);
    }
    if (req.method === "GET") {
      if(url.search&&url.search!=="?verify=1")return fail(400,"INVALID_QUERY","backup query unavailable",false,requestId);
      const latest = await deps.catalog.latest();
      const recoverable=await privateBackupStatus(rt.authPool,rt.config.ownerGoogleSub??"",process.env,url.search==="?verify=1",principal.userId)
        .catch(()=>({configured:true,latest:null,verification:null,error:"BACKUP_ARCHIVE_UNAVAILABLE"}));
      return ok({ latest, snapshotContract, recoverable }, requestId, { "cache-control": "private, no-store" });
    }
    if (req.method !== "POST") {
      return fail(405, "METHOD_NOT_ALLOWED", "GET or POST required", false, requestId);
    }
    if (
      url.search ||
      req.headers.get("origin") !== rt.config.appOrigin ||
      !rt.config.sessionSecret ||
      !verifyCsrfToken(rt.config.sessionSecret, session.id, req.headers.get("x-csrf-token"))
    ) {
      return fail(403, "CSRF_INVALID", "backup request unavailable", false, requestId);
    }
    let recoverable:Awaited<ReturnType<typeof runHostedPrivateBackup>>|{status:"FAILED"}={status:"UNCONFIGURED"};
    // The manual action shares the same daily/off-site capture fence as the
    // scheduler. A failed archive never upgrades the metadata inventory.
    try{recoverable=await runHostedPrivateBackup(rt.authPool,rt.config.ownerGoogleSub??"",process.env,principal.userId);}
    catch{recoverable={status:"FAILED"};}
    let outcome;
    try {
      outcome = await runBackupAutomation(deps, {
        nowMs: Date.now(),
        purgeEnabled: process.env.AION_BACKUP_RETENTION_PURGE_ENABLED === "1",
      });
    } catch {
      return fail(503, "BACKUP_CAPTURE_UNAVAILABLE", "Inventory operation did not complete; check the latest manifest.", false, requestId);
    }
    if (outcome.ran && (outcome.backup?.stored !== true || outcome.backup.problems.length > 0)) {
      return fail(503, "BACKUP_CAPTURE_UNAVAILABLE", "Inventory capture did not produce a usable manifest.", false, requestId);
    }
    return ok(
      {
        snapshotContract,
        recoverable,
        ran: outcome.ran,
        reason: outcome.reason ?? null,
        snapshotId: outcome.snapshotId ?? null,
        stored: outcome.backup?.stored ?? false,
        problems: outcome.backup?.problems ?? [],
        manifestHash: outcome.backup?.manifest.manifestHash ?? null,
        retention: outcome.retention
          ? { purged: outcome.retention.purged, dryRun: outcome.retention.dryRun, plannedPurge: outcome.retention.plan.purge }
          : null,
      },
      requestId,
      { "cache-control": "private, no-store" },
    );
  });
}

export default createOperationsBackupHttp();
export const config: Config = { path: "/api/v1/operations/backup" };
