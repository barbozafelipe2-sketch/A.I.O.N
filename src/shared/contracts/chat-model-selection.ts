/** User-selected modes. This product allowlist is not a claim that a route is enabled. */
export const CHAT_MODEL_CATALOG = Object.freeze({
  chat: Object.freeze({ label: "Chat", modelId: "gemini-3.8-flash", provider: "gemini" }),
  work: Object.freeze({ label: "Work", modelId: "gemini-4-hydrogen", provider: "gemini" }),
  code: Object.freeze({ label: "Code", modelId: "gemini-4-carbon", provider: "gemini" }),
  codex: Object.freeze({ label: "Codex", modelId: "gpt-6.3-astra", provider: "openai" }),
} as const);

export type ChatModelMode = keyof typeof CHAT_MODEL_CATALOG;

export function parseChatModelMode(value: unknown): ChatModelMode | null {
  return typeof value === "string" && Object.hasOwn(CHAT_MODEL_CATALOG, value)
    ? value as ChatModelMode
    : null;
}

export function pinChatModel(value: unknown) {
  const mode = parseChatModelMode(value);
  if (!mode) return null;
  const { modelId, provider } = CHAT_MODEL_CATALOG[mode];
  return Object.freeze({ version: 1 as const, mode, modelId, provider });
}

export type PinnedChatModel = NonNullable<ReturnType<typeof pinChatModel>>;

/** Storage is trusted for scope, not for accepting a new provider/ID or downgrading. */
export function readPinnedChatModel(value: unknown): PinnedChatModel | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Readonly<Record<string, unknown>>;
  if (Object.keys(row).length !== 4 ||
      !["version", "mode", "modelId", "provider"].every(key => Object.hasOwn(row, key))) return null;
  const pinned = row.version === 1 ? pinChatModel(row.mode) : null;
  return pinned && row.modelId === pinned.modelId && row.provider === pinned.provider ? pinned : null;
}
