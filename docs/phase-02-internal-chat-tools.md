# AION — ligação inicial de ferramentas no chat

O executor existente pode oferecer uma ferramenta interna de leitura para a
primeira etapa direta do Main Chat. Habilitação separada, desligada por padrão:
`AION_INTERNAL_CHAT_TOOLS_ENABLED=1`, além dos portões já exigidos pelo
Gateway, orçamento, fila, sessão e diário. A variável não concede acesso a
projetos, efeitos externos ou provedores novos.

`aion_recent_chat_status` só retorna até cinco estados recentes de tarefas
de chat no mesmo histórico do dono, sem mensagens, arquivos, projetos ou
credenciais. O modelo pode propor apenas um uso. O servidor confere nome,
versão, argumentos e a lista que foi oferecida; só lê depois de liquidar a
operação do modelo e revalidar a tarefa. O resultado e a próxima entrada da
mesma fila são gravados na transação que encerra a etapa. A continuação lê
o recibo persistido, não a lista novamente, e não recebe ferramentas.
Uma nova chamada cognitiva passa pela própria reserva e autorização.

A ativação, o comportamento hospedado e a compatibilidade do slot com
function calling não foram homologados nesta entrega. Despacho geral de
ferramentas, ações externas, missões por objetivo e justiça global da fila
continuam fora deste recorte.
