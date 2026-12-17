# Transporte do chat pessoal

O chat pessoal (sem projeto, sem tarefa de missão) publica novos avisos somente para a Netlify Background Function. Mensagens, revisões e regenerações da entrada hospedada gravam um marcador de transporte junto da tarefa. Ausência do worker nativo, configuração inválida ou chave/recuperação incompleta bloqueiam novos envios desse escopo; não transferem seu trabalho para AWL. O histórico e o recibo de idempotência de um pedido já aceito permanecem consultáveis.

O AWL retém seu papel para os caminhos de projeto/missão já configurados e para avisos antigos de tarefas pessoais sem o marcador. Nesses casos, o executor ainda exige proprietário, evento, tarefa e versão exatos, escopo e proteção contra repetições. A recuperação de avisos perdidos pelo caminho nativo reutiliza o evento original; não cria nova mensagem. Nenhuma trava existente, lançamento, reserva ou recibo é migrado, apagado ou liberado por esta alteração.

## Pausar e reativar sem reenviar

Com autorização operacional, suspender o worker nativo bloqueia admissão e publicação pessoal novas; isso não cancela trabalho que já enviou uma chamada ao provedor. Não reenvie a mensagem nem tente mover o pedido para o AWL. Identifique o status e o recibo do pedido original, mantendo a reconciliação de um efeito já iniciado. Reponha a configuração nativa e retome a fila pelo mesmo ID. Se for necessário voltar a outro binário, use o plano de rollback em docs/rollback.md, teste sua compatibilidade com os recibos e mantenha o despacho fechado até a revisão. A escolha do binário/flag de produção é separada desta alteração de código.

Prova local: PostgreSQL descartável, autenticação e funções de chat reais, efeitos/modelo simulados. Testar a entrada nativa nova, a entrega compatível antiga, pausa sem fallback, reativação, deduplicação e uma única cobrança sintética. Isso não é homologação em Netlify nem autorização de publicação.
