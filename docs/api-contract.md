# Contrato de API — Fase 01 (cap. 20.6.5)

## Envelope

- Sucesso: `{ data, requestId }`. Erro:
  `{ error: { code, message, retryable, details? }, requestId }` —
  `details` só com campos seguros, nunca stack.
- `requestId` é o id de correlação **do servidor**. A chave de
  idempotência **do cliente** viaja como `clientRequestId` no corpo das
  mutações. Os dois nunca se confundem.
- Status por classe: 400 SCHEMA_INVALID · 401 UNAUTHENTICATED · 403
  FORBIDDEN · 404 NOT_FOUND · 409 CONFLICT · 413 PAYLOAD_TOO_LARGE ·
  422 DOMAIN_INVALID · 429 RATE_LIMITED · 503 DEPENDENCY_UNAVAILABLE.
- Todas as respostas de API: `Cache-Control: no-store` + headers de
  segurança (ver `docs/security-model.md`).

## Rotas da Fase 01

| Método e rota | Auth | Descrição |
|---|---|---|
| `GET /api/v1/health` | pública | Estado genérico do processo (sem detalhes internos) |
| `GET /api/auth/google/start` | — | Inicia o fluxo OIDC (302 para o Google). 503 enquanto a fiação durável não é homologada em produção |
| `GET /api/auth/google/callback` | state OIDC | Consome o state, verifica o token, aplica a allowlist, rotaciona sessões e emite o cookie (302) |
| `GET /api/session` | sessão | Usuário mínimo + estado de reautenticação + token CSRF. Nunca devolve tokens/segredos |
| `POST /api/auth/logout` | sessão + CSRF | Revoga a sessão atual e limpa o cookie |
| `GET /api/v1/capabilities` | sessão | Estados das capacidades. Google OAuth detectado sem prova deste check = DEGRADED; slots de modelo não homologados = UNAVAILABLE |
| `GET /api/v1/budget` | sessão | Limites, reservado, gasto e restante por bucket + estado do kill switch |
| `POST /api/v1/control/dispatch` | sessão + CSRF | Kill switch. **Desligar é imediato**; religar exige reautenticação recente (403 REAUTH_REQUIRED sem ela) |

Prefixo: `/api/v1` para a API geral; exceções `/api/auth/*` e
`/api/session`, conforme o blueprint.

## Ordem de despacho (cap. 20.6.4)

Toda chamada com efeito segue: **reservar → intenção durável no diário →
revalidar epoch → despachar → recibo → conciliar**. Se o diário não
confirmar a intenção, o despacho **não acontece**. Resultado incerto
(timeout, resposta perdida) **não** libera a reserva: ela fica UNCERTAIN
segurando os fundos até a reconciliação.
