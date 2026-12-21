# Fase 08 — fechamento de código (auditoria de 2026-12-14)

Registro do que a auditoria da Fase 08 encontrou **já implementado na main**
por frentes anteriores, do que foi completado nesta rodada e do que segue
bloqueado por decisão/provisionamento do dono — nunca contornado em código.

## F08-006 — Endpoint de configurações: IMPLEMENTADO

O contrato foi definido e implementado em código (não restou decisão
pendente):

- `netlify/functions/settings.ts` — `GET/PATCH /api/v1/settings`, sempre do
  principal da sessão (sem id no caminho, sem superfície de IDOR); PATCH
  exige sessão + origem + CSRF e versão esperada (409 em conflito); sem
  banco de identidade ligado responde 503, nunca persiste em memória.
- `src/server/settings/settings-service.ts` — repositório com
  `patchSettingsInput`, preferências de notificação validadas e
  `DEFAULT_SETTINGS`.
- Interface: `src/features/settings/SettingsPane.tsx` +
  `settings-client.ts`.
- Provas: `tests/contracts/settings.test.ts`.

## F08-009 — Web Push consentido: CÓDIGO COMPLETO, ativação bloqueada

Implementado em código puro com `node:crypto` — **sem a lib `web-push`**
(nenhuma dependência nova) e **sem nenhuma chave no repositório**:

- `src/server/notifications/web-push.ts` — VAPID (JWT ES256, RFC 8292),
  selagem AES-256-GCM dos endpoints, allowlist exata de origens
  (FCM e Apple Web Push), registro/revogação por dispositivo ligado à
  sessão, teto de dispositivos, varredura de entrega com claim durável
  (uma entrega por notificação/dispositivo, sem retry em ambiguidade).
- `netlify/functions/web-push.ts` — `GET/POST /api/v1/notifications/web-push`
  (sessão + CSRF; `available:false` e 503 enquanto não configurado).
- Varredura integrada ao sweep existente (`routine-sweep.ts`, lane
  `WEB_PUSH`, só em produção com credenciais válidas, inclusive quando a
  automação geral está desabilitada).
- Cliente: `src/features/notifications/WebPushConsent.tsx` (consentimento,
  subscribe com a chave pública do servidor, revogação com unsubscribe) e
  handlers `push`/`notificationclick` em `public/sw.js` (prompt genérico,
  nenhum dado da notificação sai no push).
- Provas: `tests/contracts/web-push-stale-registration.test.ts` e, nesta
  rodada, `tests/unit/web-push-config.test.ts` (allowlist de endpoints e
  composição VAPID fail-closed; chaves dos testes são fixtures geradas em
  processo, nunca provisionadas).

### BLOQUEADO — provisionamento do dono (não é código)

A ativação exige, no ambiente Netlify de produção, as variáveis
documentadas em `.env.example`:

- `AION_WEB_PUSH_ENABLED=0` é um opt-out opcional, não é necessário habilitar outra flag.
- `AION_WEB_PUSH_VAPID_JWK` — JWK P-256 (d/x/y) gerado e custodiado pelo
  dono; a aplicação **não gera** credenciais (ver
  `phase-09-operations-wiring.md`).
- `AION_WEB_PUSH_ENDPOINT_KEY` — 32 bytes base64url, segredo de servidor.
- `AION_WEB_PUSH_CONTACT` — `mailto:` do operador.

Sem as três credenciais reais, `configuredWebPush()` devolve `null` e todo o caminho responde
desligado — comportamento intencional. O dispositivo ainda exige consentimento
local e preferência push no perfil. Uma assinatura vinculada a uma chave VAPID
antiga ou sem vínculo de chave deve ser revalidada pelo usuário; nunca envia
com outra chave. O recibo ACCEPTED comprova aceitação pelo serviço, não a
exibição no sistema operacional. Nenhum envio vivo foi executado nesta revisão.

## Demais itens da fase — estado conferido nesta auditoria

- Ambientes Business/Creative/Code/Personal: modos de projeto no servidor
  e na interface (`ProjectsPane.tsx`), com compartilhamento implementado e
  isolamento de Personal (`src/server/projects/sharing.ts` —
  `PERSONAL_NOT_SHAREABLE`).
- Voz sob demanda: `src/features/voice/speech-recognition.ts` e
  `speech-synthesis.ts`, com fallback (abordagem original, substituída pela [narração ElevenLabs](chat-narration.md)).
- PWA: `public/sw.js` + `src/features/pwa/register-service-worker.ts`
  (atualização segura); push do SW descrito acima.
- Caminhos de UI de aprovação/espera/resultado das missões:
  `CognitiveMissionDesk.tsx` (aprovar/recusar com parâmetros exatos,
  estados de espera e recibos).

## Fora de escopo (homologação, bloco 5/5 do plano de conclusão)

Validação em Safari/iPhone físico, permissões de voz em aparelho real e
sincronização entre dispositivos são prova hospedada/física — não são
código e não foram executados nesta rodada (NÃO TESTADO aqui).
