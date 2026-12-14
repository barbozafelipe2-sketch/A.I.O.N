/**
 * Registra o service worker do PWA (Fase 08) somente em build de produção.
 * Em desenvolvimento o SW fica desligado para nunca servir shell velho
 * durante o trabalho. Falha de registro é silenciosa de propósito: o PWA
 * offline é progressivo e o app continua funcionando online.
 *
 * Atualização segura: quando uma nova versão termina de instalar e fica
 * "waiting", NADA é trocado por baixo da sessão atual. A interface é
 * avisada via `onServiceWorkerUpdate` e só aplica a troca quando o
 * usuário confirma (`applyServiceWorkerUpdate` posta SKIP_WAITING — o
 * sw.js já trata a mensagem — e a página recarrega uma única vez quando
 * o novo worker assume o controle).
 */

type UpdateListener = (apply: () => void) => void;

const listeners = new Set<UpdateListener>();
let waitingWorker: ServiceWorker | null = null;
let updateAccepted = false;
let reloading = false;
let registrationStarted = false;

export function onServiceWorkerUpdate(listener: UpdateListener): () => void {
  listeners.add(listener);
  if (waitingWorker) listener(applyServiceWorkerUpdate);
  return () => listeners.delete(listener);
}

export function applyServiceWorkerUpdate(): void {
  if (!waitingWorker) return;
  updateAccepted = true;
  waitingWorker.postMessage({ type: "SKIP_WAITING" });
}

function announceUpdate(worker: ServiceWorker): void {
  waitingWorker = worker;
  for (const listener of listeners) listener(applyServiceWorkerUpdate);
}

export function registerServiceWorker(): void {
  if (typeof window === "undefined") return;
  if (!("serviceWorker" in navigator)) return;
  if (!import.meta.env.PROD || registrationStarted) return;
  registrationStarted = true;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // Só recarrega quando o usuário aceitou a atualização; a primeira
    // instalação (clients.claim) também dispara controllerchange e não
    // pode recarregar a página.
    if (!updateAccepted || reloading) return;
    reloading = true;
    window.location.reload();
  });
  const register = () => {
    void navigator.serviceWorker
      .register("/sw.js")
      .then((registration) => {
        if (registration.waiting && navigator.serviceWorker.controller) {
          announceUpdate(registration.waiting);
        }
        registration.addEventListener("updatefound", () => {
          const installing = registration.installing;
          if (!installing) return;
          installing.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) {
              announceUpdate(installing);
            }
          });
        });
      })
      .catch(() => {
        /* Offline indisponível neste navegador; nenhuma funcionalidade muda. */
      });
  };
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}
