# Reiniciar o chat principal sem reexecutar mensagens antigas

A ação **Começar chat limpo** do chat principal grava, sob a sessão confirmada do dono, um limite de histórico na conversa. Não apaga mensagens, recibos, reservas de custo, projetos, arquivos ou memórias. A próxima mensagem de chat comum usa uma fila lógica separada das execuções anteriores. Não reenvie a solicitação antiga para testar.

Mensagens antigas não preenchem o chat nem entram no contexto comum novo. O histórico permanece armazenado. As cobranças e os comprovantes anteriores permanecem ligados à operação original; um recibo que chegue tarde ainda pode ser conciliado usando a trava original. O reset não garante que um provedor, uma ferramenta externa ou o orçamento do mês estejam disponíveis. No iPhone, ao confirmar o reset, o app também limpa apenas o rascunho e a fila local do chat principal daquela aba, sem limpar a sessão nem o cache de projetos.

Repetir sem mensagens novas é idempotente. Um trabalho em execução antes do reset não ganha uma nova tentativa. A prova de CI usa PostgreSQL descartável e um modelo simulado; a publicação em produção e o uso real do dispositivo devem ser verificados separadamente.
