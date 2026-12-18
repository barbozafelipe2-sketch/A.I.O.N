# Frente 1/7 — execução de leituras externas autorizadas

O chat principal pode receber externalRead: {input: <integrationReadInput>, allowModelAccess: true} no POST /api/v1/chat/messages. A autorização é explícita, específica para uma operação e seus parâmetros, exige sessão recentemente reautenticada, CSRF, origin canônico e os portões existentes de execução paga. Não habilita projetos, arquivos armazenados, escrita externa nem delegação genérica pelo modelo. A opção AION_CHAT_EXTERNAL_READS_ENABLED permanece desligada e requer AION_INTEGRATION_READS_ENABLED.

O executor atual usa os adaptadores autenticados Google e GitHub existentes, com reserva idempotente por tarefa, limite de frequência, verificação de lease, fence, kill switch, sessão, credencial e escopo. O resultado limitado é persistido com hash; uma retomada só lê recibo confirmado e não repete a chamada. Resultado ambíguo fica em revisão. Antes do envio ao modelo a autorização e credencial são novamente conferidas. Conteúdo externo é dado não confiável; não amplia permissões. O recibo guarda dados privados em SQL; a política de retenção/expurgo ainda deve integrar a frente 7.

Replanejamento: rejeita transição com lease ativa, operação despachada/incerta ou reserva pendente, preservando etapas concluídas.

Validação pendente: contrato de admissão, expiração/revogação, replay, limites de resultado, falha entre provedor e recibo, recuperação, preço e integração do contexto. Sem ativação, CI, build ou deploy. Limitações remanescentes: UI da autorização, dispatch genérico de propostas externas, escrita por aprovação persistente, execução cognitiva de missões livres e replanejamento automático. Não se declara a frente 1/7 integralmente homologada ou concluída.

### Busca pública separada ao usar fontes privadas

Na API de chat principal, em um novo envio de texto que tenha `attachmentIds` ou `replyToId`, o cliente pode solicitar separadamente `publicSearch: {query: "eventos públicos em Miami nesta semana", confirmPublic: true}`. O cliente deve mostrar a consulta exata e obter a confirmação de que é para envio a um serviço público. Não preencha a consulta com texto do pedido privado, anexo, citação, projeto, histórico ou saída de modelo. Esse contrato não altera telas.

O backend valida a consulta (até 240 caracteres), inclui-a no hash de idempotência e cria uma autorização vinculada à sessão elegível do titular e ao novo turno. O mesmo worker, recibo e orçamento de busca são usados; o modelo só pode solicitar a execução sem alterar argumentos. Nenhuma consulta para projetos, revisão/regeneração, texto primário armazenado ou outro tipo de leitura externa é habilitada por este contrato. A consulta separada não vira contexto de buscas posteriores. Anexos e citações permanecem no fluxo de fontes do chat e não são enviados ao serviço de busca. Evidência pública obtida pode compor a missão com referências privadas autorizadas.
