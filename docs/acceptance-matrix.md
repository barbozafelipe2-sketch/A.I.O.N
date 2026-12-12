# Matriz de aceitação — Fase 01 (auto-gate)

Executado localmente em 2026-12-12 (node v24.22.1, npm 10.9.4).
Suíte: **65 testes, 10 arquivos, 65 passando, 0 falhando**.
`npm run check` (lint + typecheck nos dois tsconfigs + testes + build de
produção do Vite) = **verde**.

| Teste do blueprint | Resultado | Evidência |
|---|---|---|
| F01-T01 — build/lint/typecheck | PASS | `npm run check` verde; eslint sem achados; `tsc` nos tsconfigs de browser e servidor |
| F01-T02 — migração aplica 2× (idempotente) | NOT_RUN local | Sem Postgres na VM. Job `migration-test` do CI (`.github/workflows/ci.yml`, serviço postgres:16, `db:migrate` executado duas vezes) cobre remotamente; CI ainda não rodou (push desta fase é o primeiro). A forma da migração é fixada por testes de contrato locais (`tests/contracts/schema.test.ts`: 51 tabelas, uniques e índice parcial) |
| F01-T03 — login OIDC (state único, nonce, PKCE, issuer/audience/exp, allowlist por sub) | PASS (unitário, com fixtures) | `tests/unit/oidc.test.ts` — vetor oficial RFC 7636; verificação de assinatura real via JWKS local (jose); replay de state negado; e-mail igual com `sub` diferente negado. Login real contra o Google = BLOCKED (fiação durável + ambiente publicado, Fase 00) |
| F01-T04 — sessões (hash-only, cookie `__Host-`, rotação, expiração) | PASS | `tests/unit/session.test.ts` — o token cru nunca aparece no store; rotação invalida as anteriores; idle 24 h e absoluto 7 d |
| F01-T05 — CSRF vinculado à sessão | PASS | `tests/unit/session.test.ts` — token de outra sessão falha; métodos seguros isentos |
| F01-T06 — autorização por recurso / anti-IDOR | PASS | `tests/unit/authz.test.ts` — cross-owner = NOT_FOUND; `user_id` do corpo divergente é recusado |
| F01-T07 — aprovações (nonce único, hash de parâmetros, teto, expiração) | PASS | `tests/unit/approvals.test.ts` |
| F01-T08 — ledger (reserva nos 3 buckets, concorrência, settle idempotente, UNCERTAIN) | PASS | `tests/unit/budget.test.ts` — 20 reservas concorrentes param exatamente no teto diário (16×300k de 5M); settle com overrun registrado; release sem prova mantém fundos |
| F01-T09 — protocolo de despacho (diário antes do efeito) | PASS | `tests/unit/budget.test.ts` + `tests/unit/journal.test.ts` — com o diário falhando, `perform()` nunca é chamado; throw no despacho vira UNCERTAIN, nunca retry cego |
| F01-T10 — configuração fail-closed e redigida | PASS | `tests/unit/config.test.ts` — segredo com prefixo `VITE_` é erro fatal; erros nunca contêm valores |
| F01-T11 — redação de logs / headers | PASS | `tests/unit/observability.test.ts` |
| F01-T12 — capacidade não homologada nunca se apresenta como real | PASS | `tests/contracts/api.test.ts` — slots de modelo e execução durável = UNAVAILABLE mesmo com IDs configurados; em produção as funções de login respondem 503 até a fiação durável ser homologada |

## Fora do gate (declarado, não escondido)

- **CI no GitHub**: NOT_RUN — o primeiro push desta fase é o que pode
  dispará-lo; o resultado deve ser lido de volta no repositório.
- **Deploy/preview**: BLOCKED — créditos Netlify pausados (pendência 2).
- **Login real de ponta a ponta**: BLOCKED — depende da fiação Postgres
  (Database homologado só como DOCUMENTED) e de `OWNER_GOOGLE_SUB`
  (pendências 2 e 3).
- **npm install padrão** falha nesta VM por um bug do arborist do
  npm 10.9.4 com o grafo de peers do vitest 4 (`edgesOut`); o lockfile foi
  gerado com `--legacy-peer-deps` e `.npmrc` registra o porquê. `npm ci`
  instala o lockfile verbatim.
