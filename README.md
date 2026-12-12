# A.I.O.N.

Sistema do Blueprint 1.0 — agente pessoal do proprietário, construído fase
a fase com gate de evidência por fase (cap. 20.1). Pronúncia do nome:
"hey-on".

## Estado

- **Fase 00** (pré-homologação, parte independente): executada —
  `docs/homologation.md`. Provas ao vivo de AI Gateway, Agent Runner,
  Database, Scheduled Functions e Async Workloads estão BLOCKED (exigem
  deploy publicado/créditos) e os slots de modelo seguem **não
  homologados**.
- **Fase 01** (fundação segura): código + testes + docs neste repositório;
  gate em `docs/acceptance-matrix.md`. Nada publicado.

## Estrutura

- `src/` — frontend React + TypeScript + Vite + Tailwind (shell mínimo;
  a interface completa é a Fase 08) e `src/server/` (config, auth,
  security, budget, journal, observability, http).
- `netlify/functions/` — adaptadores finos sobre os serviços do servidor.
- `db/schema.ts` + `db/migrations/` — schema Drizzle (51 tabelas) e
  migrações.
- `tests/` — Vitest: `unit/` e `contracts/`.
- `docs/` — homologation, rollback, security-model, data-contract,
  api-contract, acceptance-matrix.

## Comandos

```bash
npm ci            # instala do lockfile
npm run check     # lint + typecheck + testes + build
npm run dev       # vite (frontend)
npm run db:generate   # gera migração a partir do schema
npm run db:migrate    # aplica migrações (exige DATABASE_URL)
```

## Regras que o código impõe

- Segredos nunca no cliente: variável secreta com prefixo `VITE_` é erro
  fatal de configuração. `.env.example` traz só nomes e valores fictícios.
- Despacho pago nasce **desligado** (`dispatch_enabled = false`) e segue a
  ordem reserva → diário → revalidação → despacho → recibo → conciliação.
- Capacidade não homologada se reporta UNAVAILABLE — nunca como real.
