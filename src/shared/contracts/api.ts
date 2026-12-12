import { z } from "zod";

/**
 * HTTP contract (Blueprint 1.0, cap. 20.6.5 / F01-05).
 * Success: { data, requestId }. Error: { error: { code, message, retryable,
 * details? }, requestId } — details carry safe fields only, never stacks.
 * `requestId` in the envelope is the SERVER correlation id; the client's
 * idempotency key travels as `clientRequestId` in mutation bodies. The two
 * are never conflated.
 */

export const errorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    retryable: z.boolean(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
  requestId: z.string(),
});

export function successBody<T>(data: T, requestId: string): { data: T; requestId: string } {
  return { data, requestId };
}

export function errorBody(
  code: string,
  message: string,
  retryable: boolean,
  requestId: string,
  details?: Record<string, unknown>,
): z.infer<typeof errorBodySchema> {
  return {
    error: { code, message, retryable, ...(details ? { details } : {}) },
    requestId,
  };
}

/** HTTP status per error class (cap. 20.6.5). */
export const HTTP_STATUS = {
  SCHEMA_INVALID: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  DOMAIN_INVALID: 422,
  RATE_LIMITED: 429,
  DEPENDENCY_UNAVAILABLE: 503,
} as const;
