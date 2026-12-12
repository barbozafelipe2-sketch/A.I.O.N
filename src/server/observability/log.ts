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
      out[k] = REDACTED_KEYS.has(k.toLowerCase()) ? "[redacted]" : redact(v, depth + 1);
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
  sink(JSON.stringify(redact(event)));
}

/** Security response headers for private API responses (cap. 20.6.3). */
export function securityHeaders(): Record<string, string> {
  return {
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}
