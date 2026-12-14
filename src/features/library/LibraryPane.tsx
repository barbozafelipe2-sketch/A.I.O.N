import { useEffect, useState } from "react";
import { z } from "zod";

/**
 * Biblioteca de arquivos (Fase 07): o painel sobre a API que já existia —
 * GET /api/v1/artifacts lista os artefatos READY do dono por escopo
 * (conta ou projeto), /preview devolve texto limitado ou só metadados e
 * /download entrega os bytes autenticados. Nada aqui cria link público:
 * pré-visualização e download passam sempre pela sessão.
 */
const entrySchema = z.object({
  id: z.string().uuid(), name: z.string(), kind: z.string(), mime: z.string(),
  sizeBytes: z.number().int().nonnegative(), sha256: z.string(),
  projectId: z.string().uuid().nullable(), taskId: z.string().uuid().nullable(),
  source: z.enum(["produced", "upload"]), createdAt: z.string(),
});
const listSchema = z.object({ data: z.object({ entries: z.array(entrySchema), nextCursor: z.string().nullable() }) });
const previewSchema = z.object({
  data: z.object({
    entry: entrySchema,
    preview: z.union([
      z.object({ type: z.literal("text"), text: z.string(), truncated: z.boolean() }),
      z.object({ type: z.literal("metadata") }),
    ]),
  }),
});
const projectsSchema = z.object({
  data: z.object({ items: z.array(z.object({ id: z.string().uuid(), name: z.string() })), nextCursor: z.string().nullable() }),
});
type Entry = z.infer<typeof entrySchema>;
type Preview = z.infer<typeof previewSchema>["data"];
type Scope = "account" | string;
type ListState =
  | { status: "loading" }
  | { status: "ready"; entries: Entry[]; nextCursor: string | null }
  | { status: "unavailable" };

const secondary = "rounded-lg border border-slate-500 px-3 py-2 text-white hover:border-sky-300 focus-visible:outline-sky-300";

function formatSize(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1).replace(".", ",") + " KB";
  return (bytes / (1024 * 1024)).toFixed(1).replace(".", ",") + " MB";
}

export function LibraryPane() {
  const [scope, setScope] = useState<Scope>("account");
  const [refresh, setRefresh] = useState(0);
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [list, setList] = useState<ListState>({ status: "loading" });
  const [cursor, setCursor] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | "loading" | "unavailable" | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/api/v1/projects", { credentials: "same-origin", cache: "no-store", signal: controller.signal });
        if (!res.ok) return;
        const parsed = projectsSchema.safeParse(await res.json());
        if (parsed.success && !controller.signal.aborted) setProjects(parsed.data.data.items);
      } catch { /* o filtro de projetos é opcional; a conta continua disponível */ }
    })();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setList({ status: "loading" });
    setOpenId(null);
    setPreview(null);
    void (async () => {
      try {
        const url = new URL("/api/v1/artifacts", window.location.origin);
        if (scope !== "account") url.searchParams.set("projectId", scope);
        if (cursor) url.searchParams.set("cursor", cursor);
        url.searchParams.set("limit", "50");
        const res = await fetch(url, { credentials: "same-origin", cache: "no-store", signal: controller.signal });
        if (!res.ok) throw Error("LIBRARY_UNAVAILABLE");
        const parsed = listSchema.parse(await res.json());
        if (controller.signal.aborted) return;
        setList(old => ({
          status: "ready",
          entries: cursor && old.status === "ready" ? [...old.entries, ...parsed.data.entries] : parsed.data.entries,
          nextCursor: parsed.data.nextCursor,
        }));
      } catch {
        if (!controller.signal.aborted) setList({ status: "unavailable" });
      }
    })();
    return () => controller.abort();
  }, [scope, cursor, refresh]);

  useEffect(() => {
    if (!openId) { setPreview(null); return; }
    const controller = new AbortController();
    setPreview("loading");
    void (async () => {
      try {
        const res = await fetch("/api/v1/artifacts/" + encodeURIComponent(openId) + "/preview",
          { credentials: "same-origin", cache: "no-store", signal: controller.signal });
        if (!res.ok) throw Error("PREVIEW_UNAVAILABLE");
        const parsed = previewSchema.parse(await res.json());
        if (!controller.signal.aborted) setPreview(parsed.data);
      } catch {
        if (!controller.signal.aborted) setPreview("unavailable");
      }
    })();
    return () => controller.abort();
  }, [openId ]);

  return <section aria-label="Biblioteca de arquivos">
    <div className="mb-4 flex flex-wrap items-center gap-3">
      <label>Escopo
        <select aria-label="Escopo da biblioteca" className="ml-2 rounded bg-slate-800 p-2" value={scope}
          onChange={e => { setCursor(null); setScope(e.target.value); }}>
          <option value="account">Conta</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>
      <button type="button" className={secondary} onClick={() => { setCursor(null); setRefresh(n => n + 1); }}>Atualizar</button>
    </div>
    {list.status === "loading" && <p role="status">Consultando a biblioteca…</p>}
    {list.status === "unavailable" && <p role="status">Biblioteca indisponível no momento.</p>}
    {list.status === "ready" && list.entries.length === 0 && <p role="status">Nenhum arquivo neste escopo ainda.</p>}
    {list.status === "ready" && list.entries.length > 0 && <>
      <ul className="divide-y divide-slate-700">
        {list.entries.map(entry => <li key={entry.id} className="py-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-medium">{entry.name}</span>
            <span className="text-sm text-slate-400">{entry.kind.toUpperCase()} · {formatSize(entry.sizeBytes)} · {entry.source === "produced" ? "Gerado" : "Enviado"} · {new Date(entry.createdAt).toLocaleString("pt-BR")}</span>
            <button type="button" className="text-sky-300" aria-expanded={openId === entry.id}
              onClick={() => setOpenId(openId === entry.id ? null : entry.id)}>
              {openId === entry.id ? "Fechar" : "Pré-visualizar"}
            </button>
            <a className="underline" href={"/api/v1/artifacts/" + encodeURIComponent(entry.id) + "/download"}>Baixar</a>
          </div>
          {openId === entry.id && <div className="mt-2">
            {preview === "loading" && <p role="status">Carregando pré-visualização…</p>}
            {preview === "unavailable" && <p role="status">Pré-visualização indisponível.</p>}
            {preview && preview !== "loading" && preview !== "unavailable" && (preview.preview.type === "text"
              ? <><pre className="whitespace-pre-wrap rounded bg-slate-900 p-3 text-sm">{preview.preview.text}</pre>
                  {preview.preview.truncated && <p className="text-sm text-slate-400">Prévia parcial — baixe o arquivo para o conteúdo completo.</p>}</>
              : <p className="text-sm text-slate-400">Arquivo binário: somente metadados. Use Baixar para obter o conteúdo.</p>)}
          </div>}
        </li>)}
      </ul>
      {list.nextCursor && <button type="button" className={secondary} onClick={() => setCursor(list.nextCursor)}>Carregar mais</button>}
    </>}
  </section>;
}
