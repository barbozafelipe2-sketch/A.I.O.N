import {describeSkillCoverage} from "../../src/server/skills/catalog-coverage.js";
import {describeTaskSkill} from "../../src/server/skills/native-runtime.js";
import {nativeSkillCommandEnabled,nativeSkillRouteEnabled} from "../../src/server/skills/catalog-flags.js";
import type { Config } from "@netlify/functions";
import { z } from "zod";
import { fail, newRequestId, ok, requireSession, safeHandler } from "../../src/server/http/handler.js";
import { hasRecentReauth, verifyCsrfToken } from "../../src/server/auth/session.js";
import { readProjectJson } from "../../src/server/projects/project-json.js";
import { getNativeContract, nativeContractIds } from "../../src/server/skills/native-contracts.js";
import { changeContract, describeAllContracts, describeContract, executeContract } from "../../src/server/skills/native-contracts-runtime.js";

const path = "/api/v1/skills/contracts";
const scanPath = path + "/private-secret-scan";
const scanSkillId = "guardiao-de-segredo";
const quarantinePath=path+"/private-input-check",quarantineSkillId="prompt-injection-defense";
const version = z.number().int().nonnegative().max(2147483646);
const skillId = z.enum(nativeContractIds as [string, ...string[]]);
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("APPROVE"), skillId, expectedVersion: version, reviewed: z.literal(true),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/), sourceRef: z.string().min(1).max(512), handlerVersion: z.string().min(1).max(64) }).strict(),
  z.object({ action: z.literal("REVOKE"), skillId, expectedVersion: version }).strict(),
  z.object({ action: z.literal("EXECUTE"), skillId, expectedVersion: version.min(1),
    requestId: z.string().uuid(), input: z.unknown() }).strict(),
]);

export default safeHandler(path, async req => {
  const id = newRequestId(), url = new URL(req.url);
  const deny = (status: number, code: string) => fail(status, code, "Native skill unavailable", status >= 500, id);
  const privateSkill=url.pathname===scanPath?scanSkillId:url.pathname===quarantinePath?quarantineSkillId:null;
  const privateScan=privateSkill!==null;
  if ((url.pathname !== path && !privateScan) || !nativeSkillRouteEnabled(req.method, privateScan)) return deny(404, "NOT_FOUND");
  const auth = await requireSession(req, id); if ("response" in auth) return auth.response;
  const { rt, principal, session } = auth.authed;
  if (!rt.authPool || !rt.config.sessionSecret) return deny(503, "SKILL_STORAGE_UNAVAILABLE");
  if (url.search) return deny(400, "INVALID_QUERY");
  if (req.method === "GET" && privateScan) {
    const contract=getNativeContract(privateSkill!);
    return contract?ok(await describeContract(rt.authPool,principal.userId,contract),id,{"cache-control":"private, no-store"}):deny(404,"NOT_FOUND");
  }
  if (req.method === "GET") {
    const [contracts,task]=await Promise.all([describeAllContracts(rt.authPool,principal.userId),describeTaskSkill(rt.authPool,principal.userId)]);
    return ok({contracts,task,catalog:describeSkillCoverage([...contracts,task])},id,{"cache-control":"private, no-store"});
  }
  if (req.method !== "POST") return deny(405, "METHOD_NOT_ALLOWED");
  if (req.headers.get("origin") !== rt.config.appOrigin || !verifyCsrfToken(rt.config.sessionSecret, session.id, req.headers.get("x-csrf-token"))) return deny(403, "CSRF_INVALID");
  if (!hasRecentReauth(session, Date.now())) return deny(403, "REAUTH_REQUIRED");
  let raw: unknown;
  try { raw = await readProjectJson(req); }
  catch (e) { return e instanceof Error && e.message === "BODY_LIMIT" ? deny(413, "BODY_LIMIT") : deny(400, "SKILL_COMMAND_INVALID"); }
  const input = command.safeParse(raw); if (!input.success) return deny(400, "SKILL_COMMAND_INVALID");
  if ((privateScan?input.data.skillId!==privateSkill:[scanSkillId,quarantineSkillId].includes(input.data.skillId))||!nativeSkillCommandEnabled(input.data.skillId)) return deny(404,"NOT_FOUND");
  const contract = getNativeContract(input.data.skillId);
  if (!contract) return deny(404, "NOT_FOUND");
  if (input.data.action === "EXECUTE") {
    const { requestId, expectedVersion } = input.data;
    const result = await executeContract(rt.authPool, principal.userId, session.id, contract,
      { requestId, expectedVersion, input: input.data.input }, privateScan);
    if (result.kind === "OK" && privateScan) return ok(result.receipt.result,id,{"cache-control":"private, no-store"});
    if (result.kind === "OK") return ok({ receipt: result.receipt, replayed: result.replayed }, id, { "cache-control": "private, no-store" });
    return deny(result.kind === "RATE_LIMIT" ? 429 : result.kind === "UNAVAILABLE" ? 503 : result.kind === "INVALID_INPUT" ? 400 : 409, result.kind);
  }
  const changed = await changeContract(rt.authPool, principal.userId, contract, input.data);
  return changed ? ok(changed, id, { "cache-control": "private, no-store" }) : deny(409, "SKILL_REVIEW_CHANGED");
});
export const config: Config = { path: ["/api/v1/skills/contracts", "/api/v1/skills/contracts/private-secret-scan","/api/v1/skills/contracts/private-input-check"] };
