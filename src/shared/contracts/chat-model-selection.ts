/** User-selected modes. This product allowlist is not a claim that a route is enabled. */
export const CHAT_MODEL_CATALOG = Object.freeze({
  chat: Object.freeze({ label: "Chat", modelId: "gemini-3.8-flash", provider: "gemini" }),
  work: Object.freeze({ label: "Work", modelId: "gemini-4-hydrogen", provider: "gemini" }),
  code: Object.freeze({ label: "Code", modelId: "gemini-4-carbon", provider: "gemini" }),
  codex: Object.freeze({ label: "Codex", modelId: "gpt-6.3-astra", provider: "openai" }),
  helium: Object.freeze({ label: "Helium", modelId: "gemini-helium", provider: "gemini" }),
  neon: Object.freeze({ label: "Neon", modelId: "gemini-4-neon", provider: "gemini" }),
  haiku55: Object.freeze({ label: "Haiku", modelId: "claude-haiku-5-5", provider: "anthropic" }),
  sonnet55: Object.freeze({ label: "Sonnet", modelId: "claude-sonnet-5-5", provider: "anthropic" }),
  opus55: Object.freeze({ label: "Opus", modelId: "claude-opus-5-5", provider: "anthropic" }),
  sonnet56: Object.freeze({ label: "Sonnet 5.6", modelId: "claude-sonnet-5-6", provider: "anthropic" }),
  opus56: Object.freeze({ label: "Opus 5.6", modelId: "claude-opus-5-6", provider: "anthropic" }),
  fable52: Object.freeze({ label: "Fable", modelId: "claude-fable-5-2", provider: "anthropic" }),
  luna6: Object.freeze({ label: "Luna", modelId: "gpt-6-luna", provider: "openai" }),
  terra61: Object.freeze({ label: "Terra", modelId: "gpt-6.1-terra", provider: "openai" }),
  sol62: Object.freeze({ label: "Sol", modelId: "gpt-6.2-sol", provider: "openai" }),
} as const);

export type ChatModelMode = keyof typeof CHAT_MODEL_CATALOG;

export const CHAT_PROVIDER_LEVELS = Object.freeze({
  gemini: Object.freeze([["Low","Flash","chat"],["Med","Helium","helium"],["High","Neon","neon"],["Max","Carbon","code"]] as const),
  anthropic: Object.freeze([["Low","Haiku","haiku55"],["Med","Sonnet 5.6","sonnet56"],["High","Opus 5.6","opus56"],["Max","Fable","fable52"]] as const),
  openai: Object.freeze([["Low","Luna","luna6"],["Med","Terra","terra61"],["High","Sol","sol62"],["Max","Astra","codex"]] as const),
} satisfies Record<string, readonly (readonly [string,string,ChatModelMode])[]>);
export type ChatProvider = keyof typeof CHAT_PROVIDER_LEVELS;
export function parseChatProvider(value: unknown): ChatProvider | null {
  return typeof value==="string"&&Object.hasOwn(CHAT_PROVIDER_LEVELS,value)?value as ChatProvider:null;
}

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
