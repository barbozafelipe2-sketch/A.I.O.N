# Frente 4/7: execução de skills nativas

A flag `AION_NATIVE_SKILLS_ENABLED=1`, desligada por padrão, habilita o
fluxo do dono e o primeiro vínculo do Skill Engine ao executor sem substituir
nenhuma das 78 skills. O único contrato executável deste lote é
`task-management` v1, leitura de até cinco estados de missões vinculadas ao
chat principal. O executor usa um handler interno, não SKILL.md remoto,
comandos, conteúdo de terceiros ou permissões concedidas pelo modelo.

`GET /api/v1/skills/task-management` mostra versão, hash esperado, permissões
e a amostra de até 50 usos recentes. `POST` admite aprovação/revogação com
sessão do dono, reautenticação, origem, CSRF e versão esperada. Para
aprovar, o dono atesta a revisão do contrato nativo, informa o hash esperado
do pin e a versão do handler. Isso não é certificação automática do conteúdo
externo. O uso exige `tasks:read`, aprovação da própria conta vinculada ao
pin atual e comprovante de aprovação em auditoria. Aprovar nova versão ou
revogar não reativa versões anteriores. O registro do catálogo não mudou.

Quando a skill está aprovada e as ferramentas internas de chat estão
habilitadas, o executor pode oferecê-la ao cérebro. Ele vincula a oferta
à versão da aprovação, revalida essa mesma aprovação antes de executar
e bloqueia se ela não estiver mais válida. Resultado, evidência do uso
e continuidade são gravados juntos. Retomar não executa a leitura outra
vez. A métrica de utilidade indica só presença de resultado, não qualidade.
O custo incremental da leitura é zero; o custo de modelo continua no
ledger de IA. O fluxo não habilita skills não registradas, nem liga o
carregamento do corpo das skills, artefatos, ferramentas de rede ou UI nova.

Validação futura: aprovação/revogação concorrentes, versão antiga,
outro dono, integridade da oferta, orçamento existente, recibo único após
recuperação e resposta honesta sem resultados.


### Contratos nativos executáveis além do Task Management (AION-004)

O catálogo registra 78 skills, mas catalogar não é executar: até este lote só
`task-management` tinha contrato nativo executável. Este lote adiciona oito
contratos, escolhidos por um critério único e verificável: skill do grupo
CORE cuja função nativa é determinística sobre dados do próprio A.I.O.N ou
função pura — sem chamada de modelo, sem rede, sem efeito externo; somente
leitura, custo incremental zero; permissões mínimas dentro do vocabulário
fechado do gate; entradas e saídas limitadas e esquematizáveis em zod
estrito. Cinco das oito são essenciais do núcleo.

| Skill | Handler | Ferramenta | Permissão | Natureza |
|---|---|---|---|---|
| protecao-de-orcamento-e-quotas | `aion.native.budget-status.v1` | `aion_skill_budget_status` | `budget:read` | lê `cost_ledger` (janelas 24h/7d/30d, CHARGE/ADJUSTMENT/REFUND líquidos) |
| vigia | `aion.native.routine-status.v1` | `aion_skill_routine_status` | `tasks:read` | lê as rotinas do dono (≤20, só metadados) |
| ancora | `aion.native.context-anchor.v1` | `aion_skill_context_anchor` | `context:read` | metadados do último `context_summaries` válido (hash+bytes, sem conteúdo) |
| knowledge-retrieval | `aion.native.memory-recall.v1` | `aion_skill_memory_recall` | `context:read` | busca em `memories` ACTIVE+NORMAL na janela de validade (ILIKE, ≤10, excerto ≤280) |
| prova-de-execucao | `aion.native.execution-proof.v1` | `aion_skill_execution_proof` | `tasks:read` | tarefa do dono + agregados de `audit_events` selados por `proofSha256` |
| find-skills | `aion.native.catalog-search.v1` | `aion_skill_catalog_search` | `context:read` | pura: busca metadados no registry (sem conteúdo de skill) |
| guardiao-de-segredo | `aion.native.secret-scan.v1` | `aion_skill_secret_scan` | `context:read` | pura: padrões categorizados com contagens — nunca devolve o material |
| contrato-anti-vagueza | `aion.native.request-check.v1` | `aion_skill_request_check` | `context:read` | pura: completude estrutural do pedido + termos vagos do vocabulário fixo |

Cada contrato tem um trigger próprio em `selection.ts` que seleciona só a
sua skill, e a maquinaria genérica de `native-contracts-runtime.ts` espelha
a do Task Management: identidade pinada à fonte do catálogo
(`handlerVersion:revision:sha256`), aprovação/revogação do dono em
`skill_versions` + `audit_events`, execução somente pelo gate da Fase 06
com a aprovação revalidada na mesma transação, `SKILL_USED` com digest,
utilidade e custo zero. O endpoint do dono é
`GET|POST /api/v1/skills/contracts`, sob a mesma flag
`AION_NATIVE_SKILLS_ENABLED` e as mesmas proteções do endpoint do Task
Management (sessão, origem, CSRF, reautenticação recente); o `POST` admite
`APPROVE`, `REVOKE` e `EXECUTE` explícito do dono, sem chamada ao modelo.
Para `APPROVE`, enviar o `sourceRef` retornado pelo `GET` junto com `sourceSha256`, `handlerVersion`, `expectedVersion` e `reviewed: true`. Se a revisão do catálogo mudar, consultar e revisar novamente, mesmo quando o conteúdo mantiver o mesmo hash. Aprovações já registradas para a referência vigente continuam válidas.

**A homologação continua sendo ato do dono.** Nenhum contrato deste lote
foi aprovado por código: sem a linha APPROVED do próprio dono, no pin
atual e com exatamente as permissões do contrato, o gate nega tudo —
`NOT_HOMOLOGATED` ou `PERMISSION_NOT_GRANTED`, com a negação registrada.
Oferecer estes contratos como ferramentas de chat do cérebro é passo
futuro, fora deste lote; o registro do catálogo não mudou.

### Uso explícito do dono sem chamada ao modelo

No mesmo endpoint e sob a mesma flag, `POST {action:"READ_STATUS",requestId,taskId,expectedVersion}` consulta exatamente uma missão existente do chat principal do dono, sem incluir projetos, mensagens, artefatos ou dados de terceiros. A skill precisa já estar aprovada para a própria conta no pin e versão atuais, com `tasks:read` e trilha de aprovação. A invocação não aprova skills nem se oferece ao modelo. O estado e a razão pública são atestados pelo digest de saída, versão efetiva da tarefa, pin, versão de aprovação e identificador do adaptador. O recibo persistido é um registro local da consulta, não uma prova de conclusão. O mesmo identificador só recupera o recibo com o mesmo alvo e autorização ainda válidos; revogar ou trocar a aprovação impede nova execução ou recuperação desta rota. Nada é ativado pelo catálogo e o custo incremental permanece zero.

## Disponibilidade da interface

O catálogo de skills nativas pode ser consultado por uma sessão autorizada mesmo sem a flag de execução. `AION_NATIVE_SKILLS_ENABLED=0` desativa o catálogo; a reautenticação, a aprovação da versão exata e as permissões continuam necessárias para executar manualmente. A varredura de segredos (inclusive pelo endpoint genérico) e o uso automático pelo cérebro continuam exigindo `=1`.
