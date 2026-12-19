/**
 * Cliente do endpoint de configurações (Fase 08, bloco F08-006).
 * GET/PATCH /api/v1/settings — envelope padrão { data } / { error }.
 * Qualquer falha vira null/código: a interface cai para os padrões e
 * nunca finge que salvou.
 */

export interface NotificationPreferences {
  push?: boolean;
  email?: boolean;
  briefing?: boolean;
}

export interface UserSettings {
  preferredName: string;
  timezone: string;
  locale: string;
  notificationPreferences: NotificationPreferences;
  runnerEnabled: boolean;
  runnerPlan: {repo:string; opusAvailable:boolean; recentReauth:boolean} | null;
  version: number;
  updatedAt: string | null;
}

export interface SettingsFields {
  preferredName?: string;
  timezone?: string;
  locale?: string;
  notificationPreferences?: NotificationPreferences;
  runnerEnabled?: boolean;
}

function parseSettings(value: unknown): UserSettings | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const plan = v.runnerPlan as Record<string, unknown> | null | undefined;
  if (
    typeof v.preferredName !== "string" ||
    typeof v.timezone !== "string" ||
    typeof v.locale !== "string" ||
    typeof v.version !== "number" ||
    typeof v.notificationPreferences !== "object" ||
    v.notificationPreferences === null
  ) {
    return null;
  }
  return {
    preferredName: v.preferredName,
    timezone: v.timezone,
    locale: v.locale,
    notificationPreferences: v.notificationPreferences as NotificationPreferences,
    runnerEnabled: v.runnerEnabled === true,
    runnerPlan: plan && typeof plan.repo === "string" && typeof plan.opusAvailable === "boolean" && typeof plan.recentReauth === "boolean"
      ? {repo:plan.repo, opusAvailable:plan.opusAvailable, recentReauth:plan.recentReauth} : null,
    version: v.version,
    updatedAt: typeof v.updatedAt === "string" ? v.updatedAt : null,
  };
}

export async function loadSettings(signal?: AbortSignal): Promise<UserSettings | null> {
  try {
    const res = await fetch("/api/v1/settings", {
      credentials: "same-origin",
      cache: "no-store",
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: unknown } | null;
    return parseSettings(body?.data);
  } catch {
    return null;
  }
}

export type SaveSettingsResult =
  | { ok: true; settings: UserSettings }
  | { ok: false; code: string };

export async function saveSettings(
  csrfToken: string,
  expectedVersion: number,
  fields: SettingsFields,
): Promise<SaveSettingsResult> {
  try {
    const res = await fetch("/api/v1/settings", {
      method: "PATCH",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
      body: JSON.stringify({ expectedVersion, fields }),
    });
    const body = (await res.json()) as {
      data?: unknown;
      error?: { code?: unknown };
    } | null;
    if (res.ok) {
      const settings = parseSettings(body?.data);
      if (settings) return { ok: true, settings };
      return { ok: false, code: "INVALID_RESPONSE" };
    }
    const code = body?.error?.code;
    return { ok: false, code: typeof code === "string" ? code : "REQUEST_UNAVAILABLE" };
  } catch {
    return { ok: false, code: "REQUEST_UNAVAILABLE" };
  }
}
