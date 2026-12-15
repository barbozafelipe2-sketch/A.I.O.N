# DB-001 — roteiro de adoção isolada de RLS (não ativado)

A configuração atual continua restrita ao proprietário: a allowlist Google é a única admissão. Não há cadastro público, tenants comerciais, administração delegada ou acesso para terceiros. A prova sintética de duas identidades não habilita nenhuma dessas funções.

`db/security/rls-isolated-probe.sql` modela uma role de execução sem login, sem posse das tabelas e sem BYPASSRLS. O SQL só aceita o banco descartável `aion_rls_disposable` com confirmação local `aion.rls_probe=DISPOSABLE_ONLY`, cria apenas fixtures próprias dentro de uma transação e encerra com rollback. Não é migração. Não executar no banco da aplicação. Em execução autorizada futura, exige admin local apto a criar role e assumir a role de prova, `ON_ERROR_STOP` e uma sessão exclusiva. Verifica negação sem contexto, leitura/escrita cruzadas, troca do titular da linha, escrita válida e troca de contexto. Não foi executado nesta entrega.

## Condições para qualquer rollout futuro

1. Separar a role proprietária/migradora da de execução, conceder somente privilégios necessários e verificar ausência de superuser, BYPASSRLS e associação à role proprietária.
2. Vincular o ID do proprietário somente depois da autenticação, na mesma conexão e transação dos dados, por `set_config(..., true)`. Nunca reutilizar um contexto de sessão. O GUC não autentica por si só: código com SQL arbitrário na role de execução poderia defini-lo. Preservar filtros por proprietário e autorização no app.
3. Inventariar cada caminho sem sessão: login OIDC, sweeps, workers/recuperação e rotas administrativas. Usar concessões específicas e contexto autenticado; não dar BYPASSRLS global. Validar as políticas em cada tabela e operação antes de ativar qualquer enforcement.
4. Em banco isolado com schema real, provar os fluxos acima, tentativa cruzada, ausência de contexto, rollback, reutilização de conexão e nenhum vazamento. Registrar SHA, versão do banco e os resultados. Usar `auth-isolation-status` apenas como inventário, não como prova.
5. Definir janela, rollback por tabela, monitoramento de login/worker e autorização explícita do proprietário. Não mudar produção neste trabalho.

Se houver decisão futura de virar SaaS, será projeto separado: onboarding explícito e revogável por tenant, separação de operadores, credenciais e chaves, autorização por recurso, isolamento/restore por tenant, auditoria, privacidade e provas em cenário multiusuário. Essas condições não estão entregues pelo probe.
