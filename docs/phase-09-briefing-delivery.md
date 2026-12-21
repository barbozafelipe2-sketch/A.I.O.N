# Fase 09 — entrega persistente do briefing

O agendador existente pode gravar o briefing como evento de sistema no chat
principal do titular ativo, com mensagem, evento, recibo e notificação interna
na mesma transação.
O texto contém somente contagens verificadas de missões e aprovações. Agenda não
é consultada e nenhuma tarefa de modelo é criada. O briefing não envia dados
externos; um aviso push genérico pode ser enviado pelo canal separado somente
mediante consentimento do perfil e do aparelho. O histórico
autenticado existente lê o mesmo evento após reconexão.

A função está disponível por padrão em produção (opt-out
`AION_DAILY_BRIEFING_ENABLED=0`), independentemente da automação geral; o sweep
verifica a janela de 8h antes da rotação das outras tarefas. Exige consentimento explícito do titular,
chat principal existente e kill switch ativo. A rota autenticada
`/api/v1/preferences/daily-briefing` lê estado e aceita consentimento com CSRF e
reautenticação recente para habilitar; pode desabilitar sem reautenticação. Não
ativa o recurso nem cria consentimento automaticamente. O chat expõe um
controle explícito para consultar a disponibilidade e mudar a preferência. A propriedade de
produção do piloto F04 continua isolada e sem esse briefing.

A prova de concorrência é local em PostgreSQL descartável: oito ticks, uma
mensagem e um recibo, nenhum job de IA. A leitura no chat autentica o escopo
por fixture explícita. Prova hospedada de 24h com o app fechado e restauração
real de banco e objetos continuam pendentes; este bloco não publica nada.
