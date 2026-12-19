import type { Config } from "@netlify/functions";
import { hasRecentReauth, verifyCsrfToken } from "../../src/server/auth/session.js";
import { fail, newRequestId, ok, requireSession, safeHandler } from "../../src/server/http/handler.js";
import { readProjectJson } from "../../src/server/projects/project-json.js";
import { readRunnerOperatorTarget } from "../../src/server/coding/operator-plan.js";
import { cognitiveMissionEnabled } from "../../src/server/missions/cognitive-mission.js";
import { patchSettingsInput, settingsRepository, type UserSettings } from "../../src/server/settings/settings-service.js";

const base = "/api/v1/settings";

/** GET/PATCH /api/v1/settings (Fase 08, bloco F08-006).
 *  As configurações são sempre as do principal da sessão: não há id no
 *  caminho, logo não existe superfície de IDOR. PATCH exige sessão +
 *  origem + CSRF e versão esperada (409 em conflito), no padrão dos
 *  demais endpoints de mutação. Sem banco de identidade ligado, o
 *  endpoint responde 503 — nunca finge persistir em memória. */
export function createSettingsHttp({ authenticate = requireSession } = {}) {
  return safeHandler(base, async (req: Request): Promise<Response> => {
    const requestId = newRequestId();
    const url = new URL(req.url);
    if (url.pathname !== base) return fail(404, "NOT_FOUND", "settings not found", false, requestId);
    const auth = await authenticate(req, requestId);
    if ("response" in auth) return auth.response;
    const { rt, principal, session } = auth.authed;
    if (!rt.authPool) {
      return fail(503, "SETTINGS_STORAGE_UNAVAILABLE", "settings storage unavailable", true, requestId);
    }
    const repo = settingsRepository(rt.authPool, principal.userId);
    const payload = (settings: UserSettings) => {
      const target = settings.runnerEnabled && cognitiveMissionEnabled() ? readRunnerOperatorTarget() : null;
      return {...settings, runnerPlan: target ? {repo:target.repo, opusAvailable:!!target.opusModel,
        recentReauth:hasRecentReauth(session, Date.now())} : null};
    };
    if (req.method === "GET") {
      if (url.search) return fail(400, "INVALID_QUERY", "settings query unavailable", false, requestId);
      return ok(payload(await repo.get()), requestId, {"cache-control":"private, no-store"});
    }
    if (req.method !== "PATCH") {
      return fail(405, "METHOD_NOT_ALLOWED", "GET or PATCH required", false, requestId);
    }
    if (
      url.search ||
      req.headers.get("origin") !== url.origin ||
      !rt.config.sessionSecret ||
      !verifyCsrfToken(rt.config.sessionSecret, session.id, req.headers.get("x-csrf-token"))
    ) {
      return fail(403, "CSRF_INVALID", "settings request unavailable", false, requestId);
    }
    let inflated: unknown;
    try {
      inflated = await readProjectJson(req);
    } catch (e) {
      return e instanceof Error && e.message === "BODY_LIMIT"
        ? fail(413, "BODY_LIMIT", "settings request unavailable", false, requestId)
        : fail(400, "INVALID_BODY", "settings request unavailable", false, requestId);
    }
    const parsed = patchSettingsInput.safeParse(inflated);
    if (!parsed.success) return fail(400, "INVALID_BODY", "settings request unavailable", false, requestId);
    const result = await repo.patch(parsed.data);
    return result.kind === "UPDATED"
      ? ok(payload(result.settings), requestId, {"cache-control":"private, no-store"})
      : fail(409, "VERSION_CHANGED", "settings changed elsewhere; reload before saving", false, requestId);
  });
}

export default createSettingsHttp();
export const config: Config = { path: "/api/v1/settings" };
