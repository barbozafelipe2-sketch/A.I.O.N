# Frente 1/7: despacho do núcleo

Com `AION_SHARED_CORE_DISPATCH_ENABLED=1` em produção, os pontos de entrada
existentes disputam o mesmo conjunto de tarefas do dono: chat com evento
publicável, objetivos de auditoria cadastrados, missões de histórico e
ocorrências manuais ou agendadas já aprovadas. As flags de cada executor
continuam necessárias. O piloto privado não usa este caminho.

O seletor usa tarefas e outbox existentes, privilegia tarefas há mais tempo
aptas quando passam de 60 segundos, e usa urgência, prioridade e prazos para
desempatar. O executor recebe somente o ID escolhido e revalida versão,
autorização, checkpoint, estado e travas no próprio fluxo. Seleção de
candidato não é recibo, nem lock distribuído entre lanes. Invocações
concorrentes podem selecionar o mesmo candidato; a reivindicação existente
decide qual executor avança. Erro em uma lane não cancela as outras. Não há
fila ou cron novo. Uma admissão de chat pode disparar a rodada; a manutenção
faz a varredura de recuperação já existente e roda o mesmo seletor.

O catálogo de chamadas do cérebro utiliza a mesma leitura autorizada para
estados de chat e missões da conversa principal (no máximo cinco), sem
acesso a mensagens, anexos ou projetos. A versão ofertada fica vinculada
à etapa paga; propostas antigas não adquirem a ferramenta nova. A continuação
consome o recibo persistido, não repete a leitura. Objetivos sem contrato
executável continuam sem despacho. A API de objetivos divulga apenas os
contratos existentes, sem habilitar serviços externos ou ações arbitrárias.

O novo seletor fica desligado por padrão. Validação adiada: manifestos e
versões de outbox, combinações de flags, arbitragem com admissão concorrente,
cancelamento entre seleção e execução, recuperação por expiração, tenant
incorreto, recibo único e ausência de efeitos quando o piloto está separado.

A recuperação hospedada e a publicação de chats pelo cron também exigem
`AION_HOSTED_CHAT_RECOVERY_ENABLED=1`. A publicação após admissão de chat
mantém os portões de execução paga. Fixtures e condições experimentais
não ganham execução em produção por este seletor.
