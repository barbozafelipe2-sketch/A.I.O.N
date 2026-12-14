# Fase 09 — ligação de métricas, alertas e limites proativos (ponto 8)

Implementação na main dos módulos que existiam só como proposta auditada
na branch `blocos-fase-09` (F09-002/F09-003/F09-005), adaptados ao layout
atual (`src/server/operations/`):

- `proactive-guard.ts` — decisão pura de proatividade (dedupe, relevância,
  aprovação, suborçamento fail-closed, janela silenciosa). Não entrega.
- `operational-alerts.ts` — ponte métricas → guard: recebe o resumo de
  `mission-metrics.ts` e os limites explícitos do operador e produz
  candidatos de alerta (custo confirmado, falhas, p95, tentativas
  incertas). Total de custo desconhecido nunca vira alerta inventado.
- `backup-manifest.ts` — contrato do manifesto de backup (Postgres, Blobs
  e diário) e do plano de restauração ordenado e com bloqueio seletivo;
  é a base do serviço de backup (`backup-service.ts`).

Quem entrega é o serviço de notificações in-app (Fase 08/09): só vereditos
DELIVER do guard viram notificação persistida, com a mesma dedupe key.

Provas locais: `tests/contracts/proactive-guard.test.ts`,
`tests/contracts/backup-manifest.test.ts` (inclui as regressões da
auditoria A-02/A-03/A-05) e `tests/contracts/operational-alerts.test.ts`.
Prova hospedada, scheduler real e restauração executada seguem NÃO
TESTADOS — ver `phase-09-briefing-restore.md` e o serviço de backup.


### Optional Web Push (consented device)

The normal owner maintenance sweep can send a single generic inbox prompt to an explicitly registered device, using existing in-app notifications. It never sends notification title, body, link, user identifier or category to the push service and does not consume the in-app result. Each notification/device delivery is durably claimed once. A crash, timeout or uncertain provider response is not retried; accepted means provider HTTP acceptance, not user receipt. Device registration is tied to the active authenticated session, revocable, and expires; logout or identity rotation stops delivery. Existing in-app preferences continue to determine which notifications are created.

Rollout stays off. Requires separately authorized VAPID P-256 signing credentials and encrypted endpoint key, configured HTTPS/PWA and service worker. Only the exact FCM and Apple Web Push origin/path forms are permitted; other endpoints fail closed. No credential generation is done by the application. No service/provider has been tested live; prove supported-browser permission, generic payload-free delivery, expiration and revocation before release. See [RFC 8292](https://www.rfc-editor.org/rfc/rfc8292) and [Apple Web Push documentation](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers).
