/**
 * Structured logging with hard redaction (Blueprint 1.0, cap. 20.6.5).
 * Logs carry requestId, route, outcome, duration and error codes — never
 * cookies, tokens, authorization headers, private content or signed URLs.
 */

const REDACTED_KEYS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "clientsecret",
  "sessionsecret",
  "password",
  "apikey",
  "code",
  "codeverifier",
  "setcookie","secret","privatekey","sessiontoken","tokenhash","csrf","csrftoken","state",
  "nonce","pkceverifier","signedurl","url","body","content","prompt","message",
  "email","userid","projectid","sessionid","databaseurl","connectionstring",
]);

export interface LogEvent {
  requestId: string;
  event: string;
  route?: string;
  outcome?: string;
  errorCode?: string;
  durationMs?: number;
  environment?: string;
  sha?: string;
  [key: string]: unknown;
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[depth-limit]";
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const normalized = k.toLowerCase().replace(/[^a-z0-9]/g,"");
      Object.defineProperty(out,k,{value:REDACTED_KEYS.has(normalized) ? "[redacted]" : redact(v,depth+1),enumerable:true,configurable:true,writable:true});
    }
    return out;
  }
  if (typeof value === "string" && value.length > 512) {
    return `${value.slice(0, 512)}…[truncated]`;
  }
  return value;
}

export function logEvent(
  event: LogEvent,
  sink: (line: string) => void = (l) => console.log(l),
): void {
  const safe:Record<string,string|number>={};
  for(const key of ["requestId","event","route","outcome","errorCode","environment","sha","method"] as const){
    const value=event[key];
    if(typeof value!=="string"||value.length>160)continue;
    if(key==="route"){
      if(value.startsWith("/")&&/^[a-zA-Z0-9_:.-]+$/.test(value.replaceAll("/","")))safe[key]=value;
    }else if(/^[a-zA-Z0-9_.:-]+$/.test(value))safe[key]=value;
  }
  if(typeof event.durationMs==="number"&&Number.isFinite(event.durationMs)&&event.durationMs>=0)safe.durationMs=event.durationMs;
  sink(JSON.stringify(safe));
}

/** Security response headers for private API responses (cap. 20.6.3). */
export function securityHeaders(): Record<string, string> {
  return {
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "cross-origin-resource-policy": "same-origin",
  };
}
