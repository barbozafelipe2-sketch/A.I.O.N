/* A.I.O.N. service worker (Fase 08) — shell offline conservador.
 *
 * Regras:
 * - Só requisições GET e somente mesma origem.
 * - /api/ NUNCA é interceptado nem cacheado: sessão, chat e dados privados
 *   passam sempre pela rede, sem cópia no Cache Storage.
 * - Navegações: network-first, com fallback para o shell cacheado.
 * - Estáticos do shell (assets versionados, manifesto, ícone): stale-while-
 *   revalidate dentro de um cache versionado; versões antigas são apagadas
 *   na ativação.
 * - Atualização não é forçada: a página pode postar {type:"SKIP_WAITING"}.
 */
const SHELL_CACHE = "aion-shell-v1";
const SHELL_ASSETS = ["/", "/index.html", "/manifest.webmanifest", "/icons/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== SHELL_CACHE).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    void self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(SHELL_CACHE);
        const shell = await cache.match("/index.html");
        return shell ?? Response.error();
      }),
    );
    return;
  }

  const isStaticShell =
    url.pathname.startsWith("/assets/") ||
    url.pathname === "/manifest.webmanifest" ||
    url.pathname.startsWith("/icons/");
  if (!isStaticShell) return;

  event.respondWith(
    caches.open(SHELL_CACHE).then(async (cache) => {
      const cached = await cache.match(request);
      const network = fetch(request)
        .then((response) => {
          if (response.ok) void cache.put(request, response.clone());
          return response;
        })
        .catch(() => cached);
      return cached ?? network;
    }),
  );
});
