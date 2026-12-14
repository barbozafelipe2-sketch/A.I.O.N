# Rollback — AION

## Protocolo para versões atuais

`npm run release:candidate` prepara a versão local e grava `dist/aion-release.json` a partir do SHA Git exato, do conteúdo web e das migrações. Preserve de forma independente o selo apresentado pelo comando, o site e o ID do deploy aprovado. O arquivo público é apenas uma declaração: `verifyPublication` exige também SHA do provedor, ID/site/contexto de produção e digest observado dos bytes publicados. O selo não cobre o pacote de Functions gerado pela Netlify; esse artefato requer prova separada. O comando não chama a Netlify e não está ligado ao build padrão ou a um deploy automático.

Para preparar rollback, obtenha os dados verificados do deploy ativo e de um anterior conhecido e use `rollbackPlanDigest`. Registre aprovação explícita do dono para esse hash, com prazo e revogação. `reviewRollback` bloqueia prazo vencido, autorização divergente, mudança de produção ou migrações diferentes. Antes de qualquer restauração manual, revalide estado e autorização e mantenha o despacho desligado. Não reverta ou restaure dados junto com a troca de versão. Se houver alteração de schema, revise compatibilidade separadamente; sem prova, não avance. Depois da troca, confira o selo publicado e os testes de fumaça. Nenhuma função deste módulo executa a troca, consulta o provedor ou consome autorização.


### Conferência de artefatos locais

`npm run release:review -- SELO SITE DEPLOY PROVEDOR.json ASSETS [FUNCTIONS SELO_FUNCTIONS]` confere os bytes exportados do candidato publicado **offline**. O JSON independente do provedor deve conter `siteId`, `deployId`, `context: "production"` e `commitSha` realmente observados. Use valores de site/ID e selos aceitos por fonte separada. O diretório ASSETS deve conter o arquivo público `aion-release.json`. Se o pacote Functions publicado e seu selo independente estiverem disponíveis, passe os dois; sem eles a saída é somente estática. Não use a declaração pública para gerar seu selo esperado. Uma saída que combine os bytes de evidência local **não** comprova que o provider ainda serve o deploy, nem a autoria da evidência coletada; registro do operador, prova de serviço e aprovação de publicação continuam separados. A ferramenta não faz deploy, rollback, requisições ou mudança de flags.

## Histórico — Fase 01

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
