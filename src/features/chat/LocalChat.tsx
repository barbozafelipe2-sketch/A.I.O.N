import { useEffect, useRef, useState, type FormEvent } from "react";

export type ChatMessage = { id: string; role: "USER" | "ASSISTANT" | "SYSTEM_EVENT"; text: string; seq: number; status: string; replyToId: string | null };
export type ChatHistory = { conversationId: string | null; messages: ChatMessage[] };
export type PendingMessage = { text: string; clientMessageId: string };
export interface LocalChatTransport {
  read(signal: AbortSignal): Promise<ChatHistory>;
  send(message: PendingMessage, signal: AbortSignal): Promise<{ messageId: string; taskId: string; seq: number; status: "QUEUED" }>;
}

/** Local first-flow component. Its transport is provided by the isolated test;
 * the production App and its Google login do not import this component yet. */
export function LocalChat({ transport }: { transport: LocalChatTransport }) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState<PendingMessage | null>(null);
  const [reload, setReload] = useState(0);
  const flight = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setChecking(true);
    setReady(false);
    void transport.read(controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      setMessages(data.messages);
      setError("");
      setReady(true);
    }).catch(() => {
      if (!controller.signal.aborted) setError("Não consegui abrir o histórico. Tente carregar de novo.");
    }).finally(() => {
      if (!controller.signal.aborted) setChecking(false);
    });
    return () => {
      controller.abort();
      flight.current?.abort();
      flight.current = null;
    };
  }, [transport, reload]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft;
    if (!ready || !text.trim() || text.length > 4_000 || flight.current) return;
    const message = retry?.text === text ? retry : { text, clientMessageId: crypto.randomUUID() };
    const controller = new AbortController();
    flight.current = controller;
    setBusy(true);
    setError("");
    try {
      const receipt = await transport.send(message, controller.signal);
      if (controller.signal.aborted) return;
      setMessages(current => current.some(m => m.id === receipt.messageId) ? current : [...current, {
        id: receipt.messageId, role: "USER" as const, text, seq: receipt.seq, status: "RECEIVED", replyToId: null,
      }].sort((left, right) => left.seq - right.seq));
      setRetry(null);
      setDraft("");
    } catch {
      if (controller.signal.aborted) return;
      setRetry(message);
      setError("Não consegui confirmar o envio. Tente novamente para recuperar a mesma mensagem.");
    } finally {
      if (flight.current === controller) {
        flight.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <section aria-label="Conversa A.I.O.N." className="w-full rounded-xl border border-slate-700 p-4 text-left">
      <p className="text-sm text-slate-300">Prévia local · modelo simulado</p>
      {checking && <p role="status">Carregando conversa…</p>}
      {error && <p role="alert" className="text-amber-300">{error}</p>}
      {!checking && !busy && (
        <button type="button" onClick={() => setReload((n) => n + 1)}>Recarregar histórico</button>
      )}
      <ol aria-label="Histórico" aria-live="polite" className="my-4 max-h-[50vh] space-y-3 overflow-auto">
        {messages.map((message) => (
          <li key={message.id} className="whitespace-pre-wrap break-words">
            <strong>{message.role === "USER" ? "Você" : "A.I.O.N."}: </strong>{message.text}
            {message.role === "USER" && message.status === "RECEIVED" &&
              !messages.some(reply => reply.role === "ASSISTANT" && reply.replyToId === message.id) &&
              <span role="status" className="block text-cyan-300">Recebida · na fila</span>}
          </li>
        ))}
      </ol>
      <form onSubmit={(event) => { void submit(event); }} className="grid gap-2">
        <label htmlFor="aion-local-chat-draft">Mensagem</label>
        <textarea id="aion-local-chat-draft" value={draft} maxLength={4_000} rows={3}
          disabled={busy} onChange={(event) => setDraft(event.currentTarget.value)}
          className="rounded-lg border border-slate-600 bg-slate-900 p-3" />
        <button type="submit" disabled={!ready || busy || !draft.trim()}
          className="rounded-lg bg-sky-500 px-4 py-2 font-medium text-slate-950 disabled:opacity-50">
          {busy ? "Enviando…" : retry?.text === draft ? "Tentar novamente" : "Enviar"}
        </button>
      </form>
    </section>
  );
}
