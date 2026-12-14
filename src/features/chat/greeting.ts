/**
 * Saudação de abertura (Fase 08, cap. 9): ao abrir o chat, o agente apresenta
 * uma saudação normal com o nome preferido configurável — sem banner.
 * Padrão aprovado no Blueprint: "E aí, Barboza! Como posso ajudar hoje?".
 *
 * A saudação é deduplicada por abertura lógica: exibida uma vez por sessão
 * lógica do usuário (aqui, a sessão da aba), sem apagar nem duplicar o
 * histórico. Quando o endpoint de configurações existir (bloco F08-006),
 * o nome preferido virá do servidor (user_settings.preferred_name) e esta
 * função continua sendo a única fonte do texto da saudação.
 */

export const DEFAULT_PREFERRED_NAME = "Barboza";

export function buildGreeting(preferredName?: string | null): string {
  const trimmed = preferredName?.trim();
  const name = trimmed ? trimmed : DEFAULT_PREFERRED_NAME;
  return `E aí, ${name}! Como posso ajudar hoje?`;
}

export interface KeyValueStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export function greetingStorageKey(userId: string): string {
  return `aion.greeting.shown.${userId}`;
}

export function shouldShowGreeting(storage: KeyValueStorage, userId: string): boolean {
  try {
    return storage.getItem(greetingStorageKey(userId)) !== "1";
  } catch {
    return true;
  }
}

export function markGreetingShown(storage: KeyValueStorage, userId: string): void {
  try {
    storage.setItem(greetingStorageKey(userId), "1");
  } catch {
    /* Sem armazenamento, a saudação pode reaparecer — nunca quebra o chat. */
  }
}
