import {getStore} from "@netlify/blobs";
import type {Config, Context} from "@netlify/functions";
import {z} from "zod";
import {lookupOwner} from "../../src/server/auth/identity.js";
import {verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail, newRequestId, requireSession, safeHandler} from "../../src/server/http/handler.js";
import {generateNarration, loadNarrationText, maxNarrationParts, narrationVoiceIssue, synthesizeNarration} from "../../src/server/voice/narration.js";
import {readProjectJson} from "../../src/server/projects/project-json.js";

const path = "/api/v1/chat/narration";
const schema = z.object({
  messageId: z.string().uuid(), version: z.number().int().positive().max(2_147_483_647), projectId: z.string().uuid().nullable(), part: z.number().int().positive().max(maxNarrationParts).optional(),
}).strict();

export function createNarrationHttp(deployContext: string, {
  authenticate = requireSession, readText = loadNarrationText, owner = lookupOwner,
  voice = () => process.env.ELEVENLABS_VOICE_ID?.trim(),
  apiKey = () => process.env.ELEVENLABS_API_KEY?.trim(),
  request = fetch,
  getCache = () => {
    const store = getStore({name: "aion-chat-narration-v1", consistency: "strong"});
    return {
      read: (id: string): Promise<ArrayBuffer | null> => store.get(`audio/${id}`, {type: "arrayBuffer"}),
      async save(id: string, bytes: ArrayBuffer) {await store.set(`audio/${id}`, bytes, {onlyIfNew: true});},
      async claim(id: string, now: number) {
        return (await store.setJSON(`claims/${id}`, now, {onlyIfNew: true})).modified;
      },
      claimTime: (id: string): Promise<number | null> => store.get(`claims/${id}`, {type: "json"}),
      release: (id: string) => store.delete(`claims/${id}`),
    };
  },
} = {}) {
  return safeHandler(path, async req => {
    const requestId = newRequestId();
    const refuse = (status: number, code: string) => fail(status, code, "Narração indisponível.", false, requestId);
    if (req.method !== "POST") return refuse(405, "METHOD_NOT_ALLOWED");
    const auth = await authenticate(req, requestId);
    if ("response" in auth) return auth.response;
    const {principal, rt, session} = auth.authed;
    const {authPool, config: runtime} = rt;
    if (req.headers.get("origin") !== runtime.appOrigin) return refuse(403, "ORIGIN_INVALID");
    if (!runtime.sessionSecret || !verifyCsrfToken(runtime.sessionSecret, session.id, req.headers.get("x-csrf-token")))
      return refuse(403, "CSRF_INVALID");
    if (runtime.appEnv !== "production" || deployContext !== "production" || !authPool || !runtime.ownerGoogleSub)
      return refuse(503, "NARRATION_UNAVAILABLE");
    if (!await owner(authPool, principal.userId, runtime.ownerGoogleSub)) return refuse(403, "OWNER_REQUIRED");
    const body = schema.safeParse(await readProjectJson(req,1024).catch(() => null));
    if (!body.success) return refuse(400, "INVALID_NARRATION_REQUEST");
    const scope = {userId: principal.userId, ...body.data};
    const text = await readText(authPool, scope);
    if (text.kind !== "TEXT")
      return refuse((text.kind === "NOT_FOUND" || text.kind === "NARRATION_PART_NOT_FOUND") ? 404 : text.kind === "NARRATION_TOO_LONG" ? 422 : 409, text.kind);
    const voiceId = voice();
    const voiceIssue=narrationVoiceIssue(voiceId);
    if (voiceIssue||!voiceId) return refuse(503,voiceIssue??"NARRATION_VOICE_MISSING");
    const rawKey=apiKey();
    const secret=rawKey&&!/[\r\n]/.test(rawKey)?rawKey:undefined;
    if(req.signal.aborted)return refuse(409,"NARRATION_CANCELLED");
    // Keep durable claim/cache as a required boundary against duplicate
    // provider charges. A browser cancellation does not retry or interrupt
    // a possibly billed provider call; the original audio can be cached.
    let cache:ReturnType<typeof getCache>;
    try{cache=getCache();}catch{return refuse(503,"NARRATION_STORAGE_UNAVAILABLE");}
    const result = await generateNarration({...scope, voice: voiceId, text: text.text}, {
      cache,canSynthesize:()=>!req.signal.aborted, ...(secret ? {synthesize: () => synthesizeNarration(request, secret, voiceId, text.text)} : {}),
    });
    if (result.kind !== "AUDIO") {
      return refuse(result.kind === "NARRATION_PENDING"||result.kind==="NARRATION_CANCELLED" ? 409 : 503,
        result.kind==="NARRATION_REJECTED"&&result.reason?result.reason:
        result.kind==="NARRATION_UNAVAILABLE"&&!secret?"NARRATION_KEY_MISSING":result.kind);
    }
    if(req.signal.aborted)return refuse(409,"NARRATION_CANCELLED");
    // A long-running synthesis must not deliver an archived, revised or
    // changed message. The already-generated private blob remains fenced by
    // owner/message/version/voice/text, and no new charge is attempted.
    const current=await readText(authPool,scope);
    if(current.kind!=="TEXT"||current.text!==text.text||current.part!==text.part||current.parts!==text.parts)
      return refuse(409,"NARRATION_MESSAGE_CHANGED");
    // The original session may have been revoked during provider I/O.
    const live=await authenticate(req,requestId);
    if("response" in live)return live.response;
    if(live.authed.session.id!==session.id||live.authed.principal.userId!==principal.userId||
      !await owner(authPool,principal.userId,runtime.ownerGoogleSub))return refuse(403,"OWNER_REQUIRED");
    if(req.signal.aborted)return refuse(409,"NARRATION_CANCELLED");
    return new Response(result.bytes, {headers: {
      "content-type": "audio/mpeg", "content-length": String(result.bytes.byteLength), "cache-control": "private, no-store",
      "x-aion-narration-part": String(text.part ?? 1), "x-aion-narration-parts": String(text.parts ?? 1),
      "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
    }});
  });
}
export default (req: Request, context: Context) => createNarrationHttp(context.deploy.context)(req);
export const config: Config = {
  path: "/api/v1/chat/narration", method: "POST",
  preferStatic:false,
  rateLimit: {action: "rate_limit", aggregateBy: ["ip"], windowLimit: 8, windowSize: 60},
};
