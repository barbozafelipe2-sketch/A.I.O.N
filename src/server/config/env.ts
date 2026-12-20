import { z } from "zod";

/**
 * Server-only configuration contract (Blueprint 1.0, cap. 20.6.1).
 *
 * Rules enforced here:
 * - Config is validated at startup; a missing value produces a REDACTED error
 *   (variable names only, never values) and blocks the dependent capability.
 * - No secret may ever be exposed to Vite: any environment key starting with
 *   `VITE_` that names a secret is a hard configuration error.
 * - APP_ORIGIN must be HTTPS outside the local/test environments.
 */

export type AppEnv = "local" | "test" | "staging" | "production";

export type Capability =
  | "google-login"
  | "database"
  | "service-oauth-encryption"
  | "model-brain"
  | "model-coder"
  | "model-image";

export interface CapabilityStatus {
  capability: Capability;
  status: "AVAILABLE" | "BLOCKED";
  /** Names of missing/invalid variables — never values. */
  missing: string[];
  reason?: string;
}

const SECRET_NAME_PATTERN = /(SECRET|PASSWORD|TOKEN|PRIVATE_KEY|ENCRYPTION_KEY|API_?KEY|DATABASE_?URL)/i;

const envSchema = z.object({
  APP_ENV: z.enum(["local", "test", "staging", "production"]).default("local"),
  APP_ORIGIN: z.string().url(),
  DATABASE_URL: z.string().min(1).optional(),
  NETLIFY_DB_URL: z.string().min(1).optional(),
  OWNER_GOOGLE_SUB: z.string().min(1).optional(),
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  SESSION_SECRET: z.string().min(32).optional(),
  OAUTH_ENCRYPTION_KEYS: z.string().min(1).optional(),
  MODEL_BRAIN_ID: z.string().min(1).optional(),
  MODEL_CODER_ID: z.string().min(1).optional(),
  MODEL_IMAGE_ID: z.string().min(1).optional(),
  BUDGET_ENFORCE_LIMITS: z.enum(["0", "1"]).optional(),
  BUDGET_DAILY_LIMIT_MICROUSD: z.coerce.number().int().nonnegative().default(5_000_000),
  BUDGET_MONTHLY_LIMIT_MICROUSD: z.coerce.number().int().nonnegative().default(100_000_000),
  BUDGET_MISSION_LIMIT_MICROUSD: z.coerce.number().int().nonnegative().default(2_000_000),
});

export type RawEnv = z.infer<typeof envSchema>;

export interface ServerConfig {
  appEnv: AppEnv;
  appOrigin: string;
  databaseUrl?: string;
  ownerGoogleSub?: string;
  googleClientId?: string;
  googleClientSecret?: string;
  sessionSecret?: string;
  oauthEncryptionKeys?: string;
  modelBrainId?: string;
  modelCoderId?: string;
  modelImageId?: string;
  budget: {
    enforceLimits?: boolean;
    dailyLimitMicrousd: number;
    monthlyLimitMicrousd: number;
    missionLimitMicrousd: number;
  };
  capabilities: CapabilityStatus[];
}

export interface ConfigError {
  /** Redacted, name-only description of what is wrong. Safe to log/return. */
  message: string;
  issues: string[];
}

function findViteSecretLeaks(source: Record<string, string | undefined>): string[] {
  return Object.keys(source).filter(
    (key) => key.startsWith("VITE_") && SECRET_NAME_PATTERN.test(key),
  );
}

function capability(
  name: Capability,
  missing: string[],
  reason?: string,
): CapabilityStatus {
  return missing.length === 0
    ? { capability: name, status: "AVAILABLE", missing: [] }
    : { capability: name, status: "BLOCKED", missing, ...(reason ? { reason } : {}) };
}

function missingOf(source: Record<string, string | undefined>, names: string[]): string[] {
  return names.filter((n) => {
    const v = source[n];
    return v === undefined || v.trim() === "";
  });
}

/**
 * Loads and validates server configuration from a raw environment map.
 * Returns a discriminated result; on failure the error is fully redacted.
 */
export function loadServerConfig(
  source: Record<string, string | undefined>,
): { ok: true; config: ServerConfig } | { ok: false; error: ConfigError } {
  const viteLeaks = findViteSecretLeaks(source);
  if (viteLeaks.length > 0) {
    return {
      ok: false,
      error: {
        message:
          "Configuration error: secret-named variables must never use the VITE_ prefix",
        issues: viteLeaks.map((k) => `${k}: secret-named VITE_ variable is forbidden`),
      },
    };
  }

  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        message: "Configuration error: invalid server configuration",
        issues: parsed.error.issues.map(
          (i) => `${i.path.join(".") || "(root)"}: ${i.code}`,
        ),
      },
    };
  }
  const env = parsed.data;

  // Origin discipline: HTTPS is mandatory outside local/test.
  const origin = new URL(env.APP_ORIGIN);
  if ((origin.protocol !== "http:" && origin.protocol !== "https:") ||
      origin.username || origin.password ||
      (env.APP_ORIGIN !== origin.origin && env.APP_ORIGIN !== `${origin.origin}/`)) {
    return {
      ok: false,
      error: {
        message: "Configuration error: APP_ORIGIN must be a canonical HTTP(S) origin",
        issues: ["APP_ORIGIN: use an origin without path, query, fragment or credentials"],
      },
    };
  }
  if (
    (env.APP_ENV === "staging" || env.APP_ENV === "production") &&
    origin.protocol !== "https:"
  ) {
    return {
      ok: false,
      error: {
        message: "Configuration error: APP_ORIGIN must be HTTPS in staging/production",
        issues: ["APP_ORIGIN: https required outside local/test"],
      },
    };
  }
  if (env.APP_ENV === "production" && /localhost|127\.0\.0\.1/.test(origin.hostname)) {
    return {
      ok: false,
      error: {
        message: "Configuration error: APP_ORIGIN must not be localhost in production",
        issues: ["APP_ORIGIN: localhost not allowed in production"],
      },
    };
  }

  const capabilities: CapabilityStatus[] = [
    capability(
      "google-login",
      missingOf(source, [
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        "SESSION_SECRET",
        "OWNER_GOOGLE_SUB",
      ]),
      "Google login stays blocked until the OAuth client, the session secret and the owner allowlist (OWNER_GOOGLE_SUB) are all configured",
    ),
    capability(
      "database",
      missingOf(source, ["DATABASE_URL"]).length === 0 ||
        missingOf(source, ["NETLIFY_DB_URL"]).length === 0
        ? []
        : ["DATABASE_URL|NETLIFY_DB_URL"],
    ),
    capability(
      "service-oauth-encryption",
      missingOf(source, ["OAUTH_ENCRYPTION_KEYS"]),
      "Service OAuth (Fase 05) stays blocked until encryption keys are configured",
    ),
    // Model slots are candidates, not homologated (Fase 00): even with an ID
    // configured, the capability only becomes AVAILABLE after homologation.
    capability("model-brain", missingOf(source, ["MODEL_BRAIN_ID"]), "slot not homologated (Fase 00)"),
    capability("model-coder", missingOf(source, ["MODEL_CODER_ID"]), "slot not homologated (Fase 00)"),
    capability("model-image", missingOf(source, ["MODEL_IMAGE_ID"]), "slot not homologated (Fase 00)"),
  ];

  const config: ServerConfig = {
    appEnv: env.APP_ENV,
    appOrigin: origin.origin,
    ...(env.DATABASE_URL ?? env.NETLIFY_DB_URL
      ? { databaseUrl: env.DATABASE_URL ?? env.NETLIFY_DB_URL }
      : {}),
    ...(env.OWNER_GOOGLE_SUB ? { ownerGoogleSub: env.OWNER_GOOGLE_SUB } : {}),
    ...(env.GOOGLE_CLIENT_ID ? { googleClientId: env.GOOGLE_CLIENT_ID } : {}),
    ...(env.GOOGLE_CLIENT_SECRET ? { googleClientSecret: env.GOOGLE_CLIENT_SECRET } : {}),
    ...(env.SESSION_SECRET ? { sessionSecret: env.SESSION_SECRET } : {}),
    ...(env.OAUTH_ENCRYPTION_KEYS ? { oauthEncryptionKeys: env.OAUTH_ENCRYPTION_KEYS } : {}),
    ...(env.MODEL_BRAIN_ID ? { modelBrainId: env.MODEL_BRAIN_ID } : {}),
    ...(env.MODEL_CODER_ID ? { modelCoderId: env.MODEL_CODER_ID } : {}),
    ...(env.MODEL_IMAGE_ID ? { modelImageId: env.MODEL_IMAGE_ID } : {}),
    budget: {
      enforceLimits: env.BUDGET_ENFORCE_LIMITS === undefined ? env.APP_ENV !== "production" : env.BUDGET_ENFORCE_LIMITS === "1",
      dailyLimitMicrousd: env.BUDGET_DAILY_LIMIT_MICROUSD,
      monthlyLimitMicrousd: env.BUDGET_MONTHLY_LIMIT_MICROUSD,
      missionLimitMicrousd: env.BUDGET_MISSION_LIMIT_MICROUSD,
    },
    capabilities,
  };
  return { ok: true, config };
}

export function capabilityStatus(
  config: ServerConfig,
  name: Capability,
): CapabilityStatus {
  const found = config.capabilities.find((c) => c.capability === name);
  if (!found) throw new Error(`unknown capability: ${name}`);
  return found;
}
