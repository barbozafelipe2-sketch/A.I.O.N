import { useEffect, useState } from "react";
import { z } from "zod";
import "./library.css";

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
type ListState = {
  entries: Entry[];
  nextCursor: string | null;
  status: "loading" | "ready" | "unavailable" | "denied";
};

const initialList: ListState = { entries: [], nextCursor: null, status: "loading" };
const get = (path: string | URL, signal: AbortSignal) =>
  fetch(path, { credentials: "same-origin", cache: "no-store", signal });

function formatSize(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1).replace(".", ",") + " KB";
  return (bytes / (1024 * 1024)).toFixed(1).replace(".", ",") + " MB";
}

function fold(value: string) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("pt-BR");
}

const libraryScope=(path:string,projectId:string|null)=>projectId?path+"?projectId="+encodeURIComponent(projectId):path;
function ArtifactPreview({ entry }: { entry: Entry }) {
  const [preview, setPreview] = useState<Preview | "loading" | "unavailable">("loading");
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await get(libraryScope("/api/v1/artifacts/" + encodeURIComponent(entry.id) + "/preview",entry.projectId), controller.signal);
        if (!res.ok) throw Error("PREVIEW_UNAVAILABLE");
        const { data } = previewSchema.parse(await res.json());
        if (data.entry.id !== entry.id || data.entry.projectId !== entry.projectId || data.entry.sha256 !== entry.sha256)
          throw Error("PREVIEW_CHANGED");
        if (!controller.signal.aborted) setPreview(data);
      } catch {
        if (!controller.signal.aborted) setPreview("unavailable");
      }
    })();
    return () => controller.abort();
  }, [entry.id, entry.projectId, entry.sha256]);

  if (preview === "loading") return <p role="status">Carregando pré-visualização…</p>;
  if (preview === "unavailable") return <p role="status">Pré-visualização indisponível. Feche e tente novamente.</p>;
  if (preview.preview.type === "metadata")
    return <p>Prévia somente de metadados. Use Baixar para obter o conteúdo.</p>;
  return <>
    <pre>{preview.preview.text}</pre>
    {preview.preview.truncated && <p>Prévia parcial. Baixe o arquivo para o conteúdo completo.</p>}
  </>;
}

function ScopedLibrary({ scope }: { scope: string }) {
  const [view, setView] = useState<"list" | "grid">("list");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [list, setList] = useState<ListState>(initialList);
  const [request, setRequest] = useState<{ cursor: string | null }>({ cursor: null });
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const url = new URL("/api/v1/artifacts", window.location.origin);
        if (scope !== "account") url.searchParams.set("projectId", scope);
        if (request.cursor) url.searchParams.set("cursor", request.cursor);
        url.searchParams.set("limit", "50");
        const res = await get(url, controller.signal);
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          if (!controller.signal.aborted) {
            setList({ entries: [], nextCursor: null, status: "denied" });
            setOpenId(null);
          }
          return;
        }
        if (!res.ok) throw Error("LIBRARY_UNAVAILABLE");
        const { data } = listSchema.parse(await res.json());
        if (data.entries.some(entry => entry.projectId !== (scope === "account" ? null : scope)))
          throw Error("LIBRARY_SCOPE_MISMATCH");
        if (controller.signal.aborted) return;
        setList(old => ({
          status: "ready",
          entries: [...new Map([
            ...(request.cursor ? old.entries : []), ...data.entries,
          ].map(entry => [entry.id, entry] as const)).values()],
          nextCursor: data.nextCursor === request.cursor ? null : data.nextCursor,
        }));
      } catch {
        if (!controller.signal.aborted) setList(old => ({ ...old, status: "unavailable" }));
      }
    })();
    return () => controller.abort();
  }, [request, scope]);

  function load(cursor: string | null) {
    if (!cursor) {
      setList(initialList);
      setOpenId(null);
    } else {
      setList(old => ({ ...old, status: "loading" }));
    }
    setRequest({ cursor });
  }

  const types = [...new Set(list.entries.map(entry => entry.kind))].sort();
  const search = fold(query.trim());
  const shown = list.entries.filter(entry => (!kind || entry.kind === kind) && fold(entry.name).includes(search));

  return <>
    <div className="library-toolbar">
      <label>Buscar nos arquivos carregados
        <input type="search" value={query} maxLength={200} onChange={e => { setOpenId(null); setQuery(e.target.value); }} />
      </label>
      <label>Tipo
        <select value={kind} onChange={e => { setOpenId(null); setKind(e.target.value); }}>
          <option value="">Todos os tipos</option>
          {types.map(type => <option key={type} value={type}>{type.toUpperCase()}</option>)}
        </select>
      </label>
      <div className="library-actions" role="group" aria-label="Modo de visualização">
        <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")}>Lista</button>
        <button type="button" aria-pressed={view === "grid"} onClick={() => setView("grid")}>Grade</button>
      </div>
      <button type="button" disabled={list.status === "loading"} onClick={() => load(null)}>Atualizar</button>
    </div>
    {list.status === "loading" && <p role="status">Consultando a biblioteca…</p>}
    {list.status === "unavailable" && <p role="status">{list.entries.length
      ? "Não foi possível carregar mais arquivos. Os arquivos já carregados continuam nesta lista."
      : "Biblioteca indisponível no momento."} <button type="button" onClick={() => load(request.cursor)}>Tentar novamente</button></p>}
    {list.status === "denied" && <p role="status">Biblioteca indisponível para este acesso.</p>}
    {list.status === "ready" && (!list.entries.length
      ? <p role="status">Nenhum arquivo neste escopo ainda.</p>
      : <p role="status">{shown.length} de {list.entries.length} arquivos carregados. {list.nextCursor ? "Há mais arquivos para carregar." : ""}</p>)}
    {list.entries.length > 0 && !shown.length && <p>Nenhum arquivo carregado corresponde aos filtros.</p>}
    {shown.length > 0 && <ul className="library-entries" data-layout={view} role="list">
      {shown.map(entry => {
        const opened = openId === entry.id, region = "artifact-preview-" + entry.id;
        return <li key={entry.id} className="library-file">
          <article>
            <div className="library-file-title">
              <span className="library-file-type">{entry.kind.toUpperCase()}</span>
              <h3>{entry.name}</h3>
            </div>
            <p className="library-file-meta">{formatSize(entry.sizeBytes)} · {entry.source === "produced" ? "Gerado" : "Enviado"} · {new Date(entry.createdAt).toLocaleString("pt-BR")}</p>
            <div className="library-actions">
              <button type="button" aria-label={(opened ? "Fechar prévia de " : "Pré-visualizar ") + entry.name}
                aria-expanded={opened} aria-controls={opened ? region : undefined} onClick={() => setOpenId(opened ? null : entry.id)}>
                {opened ? "Fechar prévia" : "Pré-visualizar"}
              </button>
              <a aria-label={"Baixar " + entry.name} href={libraryScope("/api/v1/artifacts/" + encodeURIComponent(entry.id) + (entry.source==="upload"?"/content":"/download"),entry.projectId)}>Baixar</a>
            </div>
            {opened && <div className="library-preview" id={region}><ArtifactPreview key={entry.id + ":" + entry.sha256} entry={entry} /></div>}
          </article>
        </li>;
      })}
    </ul>}
    {list.nextCursor && list.status !== "unavailable" &&
      <button type="button" disabled={list.status === "loading"} onClick={() => load(list.nextCursor)}>Carregar mais</button>}
  </>;
}

export function LibraryPane() {
  const [scope, setScope] = useState("account");
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [projectsPartial, setProjectsPartial] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await get("/api/v1/projects", controller.signal);
        if (!res.ok) return;
        const { data } = projectsSchema.parse(await res.json());
        if (!controller.signal.aborted) {
          setProjects(data.items);
          setProjectsPartial(data.nextCursor !== null);
        }
      } catch { /* O filtro de projetos é opcional; a conta continua disponível. */ }
    })();
    return () => controller.abort();
  }, []);

  return <section aria-label="Biblioteca de arquivos" className="premium-library">
    <label className="library-scope">Escopo da biblioteca
      <select value={scope} onChange={e => setScope(e.target.value)}>
        <option value="account">Conta</option>
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </label>
    {projectsPartial && <p className="library-file-meta">O seletor mostra só os projetos carregados.</p>}
    <ScopedLibrary key={scope} scope={scope} />
  </section>;
}
