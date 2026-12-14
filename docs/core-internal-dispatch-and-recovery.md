# Núcleo do AION — despacho interno e recuperação

A lista de estado do chat e a coleta da missão local passam pelo mesmo
despachante de leitura: canal e escopo vêm do executor, nome/versão/args
são restritos pelo código, e a consulta revalida conta, conversa, tarefa e
fase de execução. Não há ferramenta genérica de shell, URL nem efeito
externo; adaptadores externos ainda precisam de suas aprovações específicas.

O outbox cognitivo mantém a preferência por nova interação, salvo prazo
já crítico. Após três inícios inequívocos de primeira etapa, uma
continuação elegível há pelo menos um minuto pode ter o próximo turno
seguro. Não interrompe operação em curso. Esta política cobre as tarefas
do chat no outbox atual; ainda não é arbitragem global de todas as
classes em todos os executores.

Com `AION_HOSTED_CHAT_RECOVERY_ENABLED=1`, o scheduler normal reutiliza o
mesmo caminho de recuperação do Async Workloads: leases vencidos,
orçamento aguardando, recibos em conciliação e wakes perdidos. Não há
novo cron, ativação, modelo em repouso nem reenvio de efeitos incertos.
O código não entra no piloto privado. Homologação e ativação são
separadas desta entrega.
