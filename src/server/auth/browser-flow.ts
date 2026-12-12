import { safeEqual, sha256Hex, AUTH_FLOW_TTL_MS } from "./oidc.js";
const cookie = "__Host-aion_oidc";
export function safeReturnPath(path: string, origin: string): string {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || /[\r\n\t]/.test(path)) return "/";
  try {
    const target = new URL(path, origin);
    if (target.origin !== new URL(origin).origin || target.pathname.startsWith("//")) return "/";
    return target.pathname + target.search + target.hash;
  } catch { return "/"; }
}
export function oidcStateCookie(state: string): string {
  if (!state) throw new Error("STATE_REQUIRED");
  return cookie+"="+sha256Hex(state)+"; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age="+AUTH_FLOW_TTL_MS/1000;
}
export function clearOidcStateCookie(): string {
  return cookie+"=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0";
}
export function matchesOidcState(header: string | null, state: string): boolean {
  if (!header || !state) return false;
  const values = header.split(";").map(s=>s.trim()).filter(s=>s.startsWith(cookie+"="));
  return values.length===1 && safeEqual(values[0]!.slice(cookie.length+1),sha256Hex(state));
}
