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


### Uso explícito do dono sem chamada ao modelo

No mesmo endpoint e sob a mesma flag, `POST {action:"READ_STATUS",requestId,taskId,expectedVersion}` consulta exatamente uma missão existente do chat principal do dono, sem incluir projetos, mensagens, artefatos ou dados de terceiros. A skill precisa já estar aprovada para a própria conta no pin e versão atuais, com `tasks:read` e trilha de aprovação. A invocação não aprova skills nem se oferece ao modelo. O estado e a razão pública são atestados pelo digest de saída, versão efetiva da tarefa, pin, versão de aprovação e identificador do adaptador. O recibo persistido é um registro local da consulta, não uma prova de conclusão. O mesmo identificador só recupera o recibo com o mesmo alvo e autorização ainda válidos; revogar ou trocar a aprovação impede nova execução ou recuperação desta rota. Nada é ativado pelo catálogo e o custo incremental permanece zero.
