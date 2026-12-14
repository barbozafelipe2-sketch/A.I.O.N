/**
 * Registra o service worker do PWA (Fase 08) somente em build de produção.
 * Em desenvolvimento o SW fica desligado para nunca servir shell velho
 * durante o trabalho. Falha de registro é silenciosa de propósito: o PWA
 * offline é progressivo e o app continua funcionando online.
 */
export function registerServiceWorker(): void {
  if (typeof window === "undefined") return;
  if (!("serviceWorker" in navigator)) return;
  if (!import.meta.env.PROD) return;
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => {
      /* Offline indisponível neste navegador; nenhuma funcionalidade muda. */
    });
  });
}
