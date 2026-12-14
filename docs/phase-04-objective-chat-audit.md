# AION — primeira missão por objetivo ligada ao executor

O endpoint privado de objetivos admite uma única operação determinística:
auditar estados de até 50 tarefas do chat principal do proprietário. A
confirmação é explícita e exige sessão, CSRF e reautenticação. O servidor
fixa o plano e seus dois critérios; o usuário não fornece tipo de
ferramenta, SQL, projeto, prioridades ou parâmetros externos.

O agendador normal já existente pode executar um passo local por ciclo:
coleta o recorte, grava o checkpoint, verifica a integridade na etapa
dependente e persiste mensagem + recibo uma vez. Não usa Gateway, outro
agendador, provedor ou despacho externo. Espera elegível, último serviço e
prioridade dão ordem às missões deste recorte; isso não constitui
escalonamento global entre classes.

`AION_OBJECTIVE_MISSIONS_ENABLED=1` fica desligada até validação. O piloto
privado de rotinas não usa este caminho. Esta entrega não executa planos
arbitrários, não habilita permissões para ações externas e não oferece
interface nova. Falta ligar os demais tipos de objetivo aos controles de
autorização e adotar justiça global entre chat, missões e rotinas.
