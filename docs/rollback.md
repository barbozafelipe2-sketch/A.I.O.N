# Rollback — Fase 01

## Princípio

Nada da Fase 01 foi publicado: não há deploy, migração aplicada em banco
real nem tráfego. O rollback é, portanto, um rollback de código e de
contrato — não de dados de produção (não existem ainda).

## Código

- Cada entrega entra em poucos commits agrupados e significativos na
  branch `main`. Para reverter uma entrega: `git revert <sha>` do(s)
  commit(s) da entrega (nunca reescrever histórico publicado).
- O estado anterior à Fase 01 é o commit inicial `091ef866` (só README).
  Reverter todos os commits da Fase 01 devolve o repositório a esse estado.

## Banco de dados

- A migração `db/migrations/0000_*.sql` é **aditiva** (cria as tabelas da
  fundação) e **nunca foi aplicada** a nenhum banco real nesta fase.
- Aplicação é idempotente via `npm run db:migrate` (drizzle-kit migrate
  registra o que já rodou; rodar duas vezes é seguro — o job
  `migration-test` do CI prova isso contra Postgres 16 quando o CI rodar).
- Rollback de uma migração já aplicada em ambiente futuro: restaurar do
  backup/snapshot do banco anterior à aplicação e reverter o commit da
  migração. Não existe down-migration automática; qualquer fase que altere
  schema deve documentar aqui o seu procedimento antes de aplicar.

## Configuração

- Nenhuma variável de ambiente foi criada/alterada por esta fase
  (as de OAuth já existiam no projeto Netlify desde 2026-12-12 01:50 EST).
- Desligar a fundação em um ambiente futuro = remover as variáveis do
  contrato (`.env.example`) ou esvaziar `OWNER_GOOGLE_SUB`: o login fica
  BLOCKED (fail-closed) e as funções respondem 503, sem vazar valores.

## Kill switch

- `dispatch_enabled` nasce **false**. Mesmo com tudo implantado, nenhum
  despacho pago acontece até o proprietário ativar explicitamente via
  `POST /api/v1/control/dispatch` (com reautenticação recente).
