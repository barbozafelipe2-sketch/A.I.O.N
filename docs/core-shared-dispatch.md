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

Em produção, o seletor e recuperação usam por padrão o transporte nativo
quando sua chave e configuração são válidas; valores explícitos `0`
preservam a pausa. Lanes internas de rotinas, histórico e objetivos usam o
mesmo sweep agendado, mesmo sem habilitar a manutenção geral. Validação adiada: manifestos e
versões de outbox, combinações de flags, arbitragem com admissão concorrente,
cancelamento entre seleção e execução, recuperação por expiração, tenant
incorreto, recibo único e ausência de efeitos quando o piloto está separado.

A recuperação hospedada é parte do transporte nativo configurado em
produção com `AION_NATIVE_CHAT_BACKGROUND_KEY`; o antigo
`AION_HOSTED_CHAT_RECOVERY_ENABLED=1` continua compatível e `0` desativa.
A publicação após admissão de chat mantém os portões de execução paga,
controle do dono, autenticação do wake, versão, lease e autorização do
efeito. Lanes internas não dependem de uma nova chamada de modelo: a falha
na composição paga não bloqueia seu despacho. Fixtures e condições
experimentais não ganham execução em produção por este seletor.

O cron existente de 15 minutos recupera mensagens, missões, tarefas e
ocorrências aprovadas mesmo sem sessão aberta no navegador. A rotação de
lanes limita o tempo de execução; a recuperação pode levar mais de uma
ocorrência do cron, sem promessa de execução em horário exato. O wake
continua no worker em segundo plano com estado persistido enquanto houver próximos checkpoints
aptos. Não há novo cron, nova aprovação, gasto artificial ou garantia
de que o ambiente publicado já esteja operacional. Cancelar uma missão
marca seus filhos em voo para cancelar após conciliar recibos, preserva
leases e efeitos incertos, bloqueia novas etapas e não publica uma nova
resposta de um filho cancelado. Repetir a mesma solicitação de cancelamento
retorna o estado já registrado. A prestação de contas do efeito iniciado
permanece obrigatória.
