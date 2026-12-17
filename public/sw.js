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
const SHELL_CACHE = "aion-shell-release-__AION_RELEASE_CACHE__";
const SHELL_ASSETS = ["/", "/index.html", "/manifest.webmanifest", "/icons/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS.map((url) => new Request(url, {cache:"reload"})))),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => /^aion-shell-(?:v[0-9]+|release-(?:[a-f0-9]{20}|__AION_RELEASE_CACHE__))$/.test(key) && key !== SHELL_CACHE).map((key) => caches.delete(key))),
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
  if (url.pathname === "/release.json" || url.pathname === "/api" || url.pathname.startsWith("/api/") || url.pathname.startsWith("/.netlify/")) return;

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


// Push carries no notification payload or URL. Show one generic prompt, and
// only open the same-origin app. The authenticated inbox contains the details.
self.addEventListener("push", (event) => {
  event.waitUntil(self.registration.showNotification("A.I.O.N.",{
    body:"Abra o app para consultar suas notificações.",
    icon:"/icons/icon.svg",
    tag:"aion-inbox",
  }));
});
self.addEventListener("notificationclick", (event) => {
  if(event.notification.tag!=="aion-inbox")return;
  event.notification.close();
  event.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then((windows) => {
    const current=windows.find((client) => new URL(client.url).origin===self.location.origin);
    return current?current.focus():self.clients.openWindow(new URL("/",self.location.origin).href);
  }));
});
