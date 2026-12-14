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
