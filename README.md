# A.I.O.N.

Sistema do Blueprint 1.0 — agente pessoal do proprietário, construído fase
a fase com gate de evidência por fase (cap. 20.1). Pronúncia do nome:
"hey-on".

## Estado

- **Fases 01–09**: implementadas na `main` (fundação e segurança, cérebro
  e chat, memória, VIGIA e missões, integrações, Skill Engine, artefatos,
  interface e operação), com homologação por fase registrada em
  `docs/acceptance-matrix.md` — implementação não é homologação: os
  gates pendentes de cada fase constam da matriz.
- **Fase 00** (pré-homologação): parte independente executada —
  `docs/homologation.md`. Provas ao vivo que exigem créditos seguem
  BLOCKED e os slots de modelo, **não homologados**.
- **Fase 10** (homologação final e publicação): iniciada. Há versão
  publicada na Netlify (`aion-agent`); o SHA publicado pode divergir do
  HEAD da `main` — a correspondência é verificada no gate de release,
  não presumida.

## Estrutura

- `src/` — frontend React + TypeScript + Vite + Tailwind (interface da
  Fase 08) e `src/server/` (config, auth, security, budget, journal,
  observability, http).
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
