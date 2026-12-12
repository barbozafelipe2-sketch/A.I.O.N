# Homologação — Fase 00 (parte independente)

Data: 2026-12-12. Método: documentação oficial pública da Netlify + estado
verificado do repositório. Nenhum teste pago, nenhum deploy, nenhum ambiente
publicado foi usado nesta fase — tudo que exige um deles está **BLOCKED**,
com a pendência correspondente registrada no caderno do projeto.

Classificação: **VERIFIED** (provado por execução/leitura direta) ·
**DOCUMENTED** (documentação oficial, sem prova ao vivo) · **BLOCKED**
(depende de deploy publicado, créditos ou decisão do proprietário).

## Inventário verificado

| Item | Estado | Evidência |
|---|---|---|
| Repo `barbozafelipe2-sketch/A.I.O.N` | VERIFIED | Só `README.md` (9 B), HEAD `091ef866` na fundação deste pacote |
| Netlify `aion-agent` vinculado ao repo, produção na `main` | VERIFIED | Verificado em 2026-12-12 03:23 EST |
| Env vars `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` no projeto | VERIFIED | Gravadas e conferidas por sufixo mascarado em 2026-12-12 01:50 EST (4 contextos de deploy) |
| Deploys Netlify | BLOCKED | Créditos esgotados nas duas equipes do proprietário; deploys de produção pausados |

## Capacidades da plataforma (documentação oficial)

| Capacidade | Estado | Fonte / nota |
|---|---|---|
| AI Gateway | DOCUMENTED (prova ao vivo BLOCKED) | docs.netlify.com/build/ai-gateway/overview/ — injeta chaves de provedor (OpenAI, Anthropic, Gemini, OpenRouter, TypeSafe) nos contextos de computação e cobra em créditos Netlify; planos credit-based; **ativa só após o primeiro deploy de produção** |
| Agent Runner | DOCUMENTED (execução BLOCKED) | netlify.com (knowledge base) + skill oficial netlify/context-and-tools — CLI `netlify agents:create/show/list/stop`, agentes claude/codex/gemini, saída em branch; **consome créditos do plano** |
| Netlify Database | DOCUMENTED, GA (provisionamento BLOCKED) | `@netlify/database`, env `NETLIFY_DB_URL`, migrações em `netlify/database/migrations/` aplicadas no deploy; branch por deploy preview. **Adapter Drizzle `drizzle-orm/netlify-db` existe apenas na linha `@beta` do drizzle-orm** — a Fase 01 usa `pg-core` estável e a fiação de runtime fica para quando houver deploy |
| Netlify Blobs | DOCUMENTED | `@netlify/blobs`, `getStore`; consistência eventual por padrão (forte opcional); **sem locking/transações, last-write-wins; store de site compartilhado entre contextos de deploy** |
| Functions | DOCUMENTED | Limite síncrono de 60 s; background de 15 min |
| Scheduled Functions | DOCUMENTED (prova ao vivo BLOCKED) | Cron em UTC, **só em deploys de produção publicados**, limite de 30 s |
| Async Workloads | DOCUMENTED (prova ao vivo BLOCKED) | docs.netlify.com/build/async-workloads/ — extensão precisa estar habilitada na equipe; `@netlify/async-workloads`, `step.run`/`step.sleep`; 4 retentativas padrão (5 tentativas); dead-letter de 30 dias; estado em Blobs |

## Achados de desenho

1. **Blobs não comprova o DurableJournal (cap. 20.6.4).** Sem locking nem
   transações e com last-write-wins, o Blobs sozinho não prova a
   independência/integridade que o contrato do diário exige. A Fase 01
   entrega a interface + implementação em memória para testes; o backend de
   produção fica BLOCKED até uma prova com um store adequado (candidato:
   Postgres via Netlify Database).
2. **IDs de modelo dos slots (Terra / Sonnet / Sunburst) NÃO confirmados.**
   A documentação oficial cita outros IDs (ex.: gpt-5,
   claude-sonnet-4-5-20250929, modelos Gemini). Os slots permanecem
   candidatos não homologados: `capabilityReport` os expõe como
   UNAVAILABLE e nenhum endpoint cognitivo existe na Fase 01 (F01-T12).

## Itens BLOCKED (pendências do proprietário)

1. Orçamento experimental confirmado para testes pagos da Fase 00
   (limites do cap. 19 já aprovados no blueprint; falta a confirmação de uso).
2. Créditos Netlify — validações em ambiente publicado bloqueadas até o
   ciclo virar ou haver top-up.
3. `OWNER_GOOGLE_SUB` — `sub` estável do proprietário, necessário à
   allowlist/bootstrap da Fase 01 (obtido no primeiro login real ou
   fornecido por ele).
4. Criação do GitHub App (cap. 12.8 / Fase 05) — ato em nível de conta,
   só com o proprietário.
5. Homologação dos modelos — IDs reais/disponibilidade de Terra, Sonnet e
   Sunburst exigem prova da Fase 00; qualquer custo retorna ao item 1.
