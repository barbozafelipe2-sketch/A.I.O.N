import { z } from "zod";
import type { AuthPool } from "../auth/identity.js";

/**
 * Configurações do usuário (Fase 08, bloco F08-006; cap. 20.6.2:
 * user_settings). Contrato decidido na implementação (registrado para o
 * Felipe; reversível):
 * - Endpoint próprio GET/PATCH /api/v1/settings — o /api/session NÃO muda.
 * - Sem linha em user_settings, GET devolve os padrões abaixo com
 *   version 0 (nada é gravado até o primeiro PATCH).
 * - PATCH é otimista: expectedVersion precisa igualar a versão atual
 *   (0 = ainda sem linha); conflito responde 409 VERSION_CHANGED, no
 *   mesmo padrão do PATCH de projetos.
 * - notification_preferences é mesclado por chave (não substitui o JSON
 *   inteiro): as chaves desta entrega são push, email e briefing. Elas só
 *   ganham efeito com o F08-009/Fase 09 — gravar a preferência antes do
 *   consumidor existir é declarado, não fingido.
 * - Avatar NÃO é editável nesta entrega: a foto da conta Google não é
 *   guardada pelo fluxo de auth e upload próprio depende do storage da
 *   Fase 07 homologado. Nenhum campo de avatar entra no contrato.
 */

export const notificationPreferencesSchema = z
  .object({
    push: z.boolean().optional(),
    email: z.boolean().optional(),
    briefing: z.boolean().optional(),
  })
  .strict();

export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;

const preferredName = z.string().trim().min(1).max(80);
const timezone = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(
    (value) => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    },
    { message: "unknown IANA timezone" },
  );
const locale = z
  .string()
  .trim()
  .min(2)
  .max(16)
  .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/);

export const patchSettingsInput = z
  .object({
    expectedVersion: z.number().int().min(0).max(2147483646),
    fields: z
      .object({
        preferredName: preferredName.optional(),
        timezone: timezone.optional(),
        locale: locale.optional(),
        runnerEnabled: z.boolean().optional(),
        notificationPreferences: notificationPreferencesSchema.optional(),
      })
      .strict()
      .refine((v) => Object.keys(v).length > 0),
  })
  .strict();

export interface UserSettings {
  preferredName: string;
  timezone: string;
  locale: string;
  notificationPreferences: NotificationPreferences;
  runnerEnabled: boolean;
  version: number;
  updatedAt: string | null;
}

export const DEFAULT_SETTINGS: Omit<UserSettings, "version" | "updatedAt"> = {
  preferredName: "Barboza",
  timezone: "America/New_York",
  locale: "pt-BR",
  notificationPreferences: {},
  runnerEnabled: false,
};

type SettingsRow = {
  preferred_name: string;
  timezone: string;
  locale: string;
  notification_preferences: NotificationPreferences;
  runner_enabled: boolean;
  version: number;
  updated_at: Date;
};

const columns = "preferred_name,timezone,locale,notification_preferences,runner_enabled,version,updated_at";

const mapped = (row: SettingsRow): UserSettings => ({
  preferredName: row.preferred_name,
  timezone: row.timezone,
  locale: row.locale,
  notificationPreferences: row.notification_preferences ?? {},
  runnerEnabled: row.runner_enabled === true,
  version: row.version,
  updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
});

export function settingsRepository(pool: AuthPool, ownerId: string) {
  const owner = z.string().uuid().parse(ownerId);
  return {
    async get(): Promise<UserSettings> {
      const { rows: [row] } = await pool.query<SettingsRow>(
        "SELECT " + columns + " FROM user_settings WHERE user_id=$1",
        [owner],
      );
      return row ? mapped(row) : { ...DEFAULT_SETTINGS, version: 0, updatedAt: null };
    },
    async patch(raw: unknown): Promise<
      { kind: "UPDATED"; settings: UserSettings } | { kind: "STALE" }
    > {
      const x = patchSettingsInput.parse(raw);
      const { rows: [row] } = await pool.query<SettingsRow>(
        "SELECT " + columns + " FROM user_settings WHERE user_id=$1",
        [owner],
      );
      const current: UserSettings = row
        ? mapped(row)
        : { ...DEFAULT_SETTINGS, version: 0, updatedAt: null };
      if (current.version !== x.expectedVersion) return { kind: "STALE" } as const;
      const f = x.fields;
      const next = {
        preferredName: f.preferredName ?? current.preferredName,
        timezone: f.timezone ?? current.timezone,
        locale: f.locale ?? current.locale,
        runnerEnabled: f.runnerEnabled ?? current.runnerEnabled,
        notificationPreferences: {
          ...current.notificationPreferences,
          ...(f.notificationPreferences ?? {}),
        },
      };
      if (!row) {
        const { rows: [inserted] } = await pool.query<SettingsRow>(
          "INSERT INTO user_settings(user_id,preferred_name,timezone,locale,notification_preferences,runner_enabled) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id) DO NOTHING RETURNING " + columns,
          [owner, next.preferredName, next.timezone, next.locale, JSON.stringify(next.notificationPreferences), next.runnerEnabled],
        );
        return inserted
          ? ({ kind: "UPDATED", settings: mapped(inserted) } as const)
          : ({ kind: "STALE" } as const);
      }
      const { rows: [updated] } = await pool.query<SettingsRow>(
        "UPDATE user_settings SET preferred_name=$2,timezone=$3,locale=$4,notification_preferences=$5,runner_enabled=$6,version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND version=$7 RETURNING " + columns,
        [owner, next.preferredName, next.timezone, next.locale, JSON.stringify(next.notificationPreferences), next.runnerEnabled, x.expectedVersion],
      );
      return updated
        ? ({ kind: "UPDATED", settings: mapped(updated) } as const)
        : ({ kind: "STALE" } as const);
    },
  };
}

/** Preference only; never grants capability, spend approval, or provider admission. */
export async function isRunnerEnabled(pool: Pick<AuthPool, "query">, user: string): Promise<boolean> {
  const { rows: [row] } = await pool.query<{runner_enabled:boolean}>(
    "SELECT runner_enabled FROM user_settings WHERE user_id=$1", [user],
  );
  return row?.runner_enabled === true;
}
