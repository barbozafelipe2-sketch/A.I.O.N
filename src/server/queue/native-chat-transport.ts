import { timingSafeEqual } from "node:crypto";
import type { Wake } from "./outbox.js";

export const nativeChatPath = "/.netlify/functions/aion-chat-background";
const maxBody = 2048;
type Env = Record<string, string | undefined>;

export function nativeChatRequested(env: Env) {
  const explicit = env.AION_NATIVE_CHAT_BACKGROUND_ENABLED;
  if (explicit !== undefined) return explicit === "1";
  // A ready native chat uses its own transport. Legacy in-flight events
  // still reach the same task/version fence. Explicit 0 stops new account
  // admissions/publications; it does not enable a second account sender.
  return hostedRecoveryEnabled(env) && configuredKey(env) !== undefined;
}

function configuredKey(env: Env) {
  const value = env.AION_NATIVE_CHAT_BACKGROUND_KEY;
  return value && /^[a-fA-F0-9]{64}$/.test(value) ? value : undefined;
}

/** Recovery is integral to a configured production background worker, not a
 * second manual activation. Explicit disable and nonproduction remain scoped. */
export function hostedRecoveryEnabled(env:Env){
  const explicit=env.AION_HOSTED_CHAT_RECOVERY_ENABLED;
  return explicit===undefined?env.APP_ENV==="production"&&configuredKey(env)!==undefined:explicit==="1";
}

export function nativeChatTransportReady(env: Env) {
  return nativeChatRequested(env) && hostedRecoveryEnabled(env) &&
    configuredKey(env) !== undefined;
}

export const nativeMissionToolEvent = "aion.mission.tool.v1" as const;

function makeNativeBackgroundSender<Payload>(origin: string, env: Env, request: typeof fetch) {
  return async (wake: Payload) => {
    const key = configuredKey(env);
    if (!key || !nativeChatTransportReady(env)) return { accepted: false };
    const url = new URL(nativeChatPath, origin);
    const res = await request(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: JSON.stringify(wake),
    });
    void res.body?.cancel().catch(() => undefined);
    return { accepted: res.status === 202 };
  };
}

export function makeNativeChatSender(origin: string, env: Env, request: typeof fetch = fetch) {
  return makeNativeBackgroundSender<Wake>(origin, env, request);
}

export function makeNativeMissionToolSender(origin: string, env: Env, request: typeof fetch = fetch) {
  const send = makeNativeBackgroundSender<{event: typeof nativeMissionToolEvent; data: unknown}>(origin, env, request);
  return (data: unknown) => send({event: nativeMissionToolEvent, data});
}

export function unpackNativeBackgroundWake(wake: unknown) {
  if (wake && typeof wake === "object" && "event" in wake && "data" in wake &&
      Object.keys(wake).length === 2 && wake.event === nativeMissionToolEvent) {
    return {event: nativeMissionToolEvent, data: wake.data};
  }
  return {event: "aion.chat.wake.v1" as const, data: wake};
}

export async function readNativeChatWake(req: Request, env: Env): Promise<unknown> {
  const key = configuredKey(env);
  if (!key || !nativeChatTransportReady(env) || req.method !== "POST" ||
      req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return null;
  const auth = req.headers.get("authorization");
  if (!auth || !/^[\x20-\x7e]{71}$/.test(auth) || !timingSafeEqual(Buffer.from(auth), Buffer.from("Bearer " + key))) return null;
  const reader = req.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, json = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBody) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      json += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(json + decoder.decode()) as unknown;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
