# Chat A.I.O.N.: bloqueios, duração e interrupção

Uma mensagem com HTTP 202 foi aceita; isso não é a resposta do modelo.
O histórico é persistido no servidor e consultado em requisições separadas.
Fechar o navegador não cancela uma tarefa já admitida.

| Onde | O que pode impedir resposta | Como agir |
| --- | --- | --- |
| Navegador / rede | Sessão expirada, caixa vazia, aceite ainda não confirmado, fila local de confirmações cheia | Autenticar de novo se necessário e consultar o recibo do envio. Não reenviar automaticamente. |
| Admissão no servidor | Ambiente não produtivo, projeto não habilitado/ativo, conta fora do modo autorizado, despacho pausado | Distinguir o motivo antes de mostrar o estado; respeitar pausa explícita e escopo. |
| Dependências | Banco, chave e URL do AI Gateway, modelo e tarifa, chave privada do transporte nativo e varredura agendada | Corrigir a dependência real; uma flag não cria o recurso. O worker nativo não exige os atestados do transporte AWL. |
| Fila do worker | Trava não inicializada, worker ativo, tarefa anterior com recibo pendente, wake não entregue | Recuperar pelo mesmo ID e pela mesma versão. Não repetir uma chamada de efeito incerto nem liberar um worker ativo. |
| Preço/capacidade | Orçamento insuficiente, modelo indisponível, entrada acima do limite, quota de saída | Usar reserva existente e mensagens claras. Os limites de contexto, saída e tempo são independentes. |
| Integrações e operações | Credenciais/permissões ausentes, projeto desconectado, escrita sem aprovação | Recurso local não deve depender de integração não relacionada; mantenha autorização na escrita externa. |
| Rotinas e publicação | Lane desligada, recuperação não rodou, deploy aprovado ainda não publicado | Verificar o SHA servido e a execução com recibo; CI verde não é evidência de produção. |

## Tempo de chamada

- **Confirmação do envio:** o tempo de espera do navegador é da requisição de
  aceite, não do modelo. Uma confirmação perdida não autoriza reenvio.
- **Worker nativo:** 5 minutos por chamada ao modelo por padrão. O operador
  pode configurar `AION_NATIVE_CHAT_TIMEOUT_MS` entre 1.000 e 600.000 no
  escopo Functions. Valor inválido usa o padrão sem bloquear o chat.
- **AWL legado:** mantém 2 minutos. Só a Function nativa, autenticada,
  recebe a janela maior, inclusive durante transição entre transportes.
- **Trava temporária de execução:** acompanha o prazo do modelo, com margem
  de 60 segundos e sem ficar abaixo de 180 segundos. Não é confirmação de
  sucesso ou liquidação de custo.
- **Plataforma:** [Netlify Functions](https://docs.netlify.com/build/functions/configuration/)
  documenta 60 segundos para execução síncrona e
  [15 minutos por invocação em background](https://docs.netlify.com/build/functions/background-functions/).
  O Gateway e o provedor podem encerrar a conexão antes disso.
  Um timeout após o despacho continua sendo efeito incerto, não uma chamada
  gratuita nem motivo para retry automático.

## Parar e recuperar

- O comando **para** cancela imediatamente a tarefa na fila quando ainda não há
  execução ou custo pendente. Numa chamada já entregue ao provedor, registra
  a interrupção e impede nova continuação; não promete cancelar o provedor
  nem estornar uma cobrança.
- A recuperação primeiro tenta retomar a resposta e o recibo do worker
  anterior. Se só restou um recibo de cobrança verificável, sem resposta,
  concilia uma única vez, preserva o histórico e encerra a tarefa como
  parcial (ou cancelada, se Parar foi solicitado). Isso não repete a chamada.
- Sem recibo suficiente, o registro continua em conferência. Tempo expirado,
  por si só, não comprova se o provedor executou ou cobrou a chamada.


## Conversas curtas e múltiplos pedidos

- O chat pessoal sem arquivos, referências nem leitura externa explícita usa
  uma trava pela conversa, na mesma fila e dentro do orçamento da conta.
  Mensagens aceitas antes da mudança, projetos e missões mantêm sua faixa.
- Pedidos pessoais são processados na ordem de envio. Um pedido posterior
  inclui a resposta que chegou depois da sua admissão, desde que responda a
  um pedido anterior do mesmo chat e continue autorizada como contexto.
- Se o transporte nativo estiver completo, ele atende o chat simples mesmo
  com AWL instalado. Uma configuração explícita em `0` mantém AWL.
- Digite `para` para interromper só o último pedido. Um número exato pode
  indicar outro pedido; para instruções ambíguas, o chat pede que selecione.
  Não há uma nova chamada ao modelo para interpretar o comando. Se já foi
  despachado, pode haver uso cobrado mesmo quando a resposta é interrompida.
- Texto útil sem indicação confiável de fim fica disponível como parcial.
  Respostas filtradas ou vazias não são inventadas, nem disparadas de novo.

### A receipt is not a conversation-wide lock

For ordinary personal chat, a model permit is fenced per task. While an older turn has an active worker, later turns still wait in order. When a turn reaches effect reconciliation and no worker lease remains, its next turn can execute in the same conversation, without a history reset. Project chat, mission children and pre-isolation traffic retain their existing execution policy.

The old operation and reservation remain pending until verified evidence arrives; no provider request is replayed, and unresolved reservations still count against the owner's budget. A late settlement uses the exact old operation and can preserve an existing partial reply. When another turn has already started, a late reply cannot automatically start another tool, mission or continuation for the older turn. An already-held legacy conversation lock is recognized only for its actual owner operation. Do not downgrade to a runtime unaware of per-turn holds while those holds are outstanding.

### Worker nativo com modelo manual

A admissão e o executor compartilham a mesma leitura de configuração. Uma rota manual válida não depende de uma configuração duplicada de Terra. Nas tarefas novas, a escolha persistida e a versão exata da rota são obrigatórias; uma tarefa antiga sem rota legada não é redirecionada para outro modelo. A configuração legada ainda serve os recibos e tarefas anteriores quando disponível.

O worker nativo depende da chave de transporte, recuperação configurada, sessão e controles de despacho no banco, do gateway e da tarifa aplicável. A execução continua registrando reserva e jornal reais antes de chamar o provedor. Os indicadores de homologação do caminho legado não são exigidos pelo worker nativo. Opt-outs explícitos de admissão, executor e busca continuam valendo. A busca mantém site, credencial, tarifa, consentimento e recibo próprios.

### Exact GitHub files and configured integrations

The chat accepts a single GitHub blob link on main or a full SHA, including an optional line range, binds it to the submitted message, resolves the immutable commit and verifies that the path is a normal blob, not a symlink. Receipts explicitly describe coverage. A linked account still needs repository access.

Production defaults for stored text, manual model selection, private storage and document previews now align with admission and runtime when their actual dependencies are configured. The authenticated integrations read endpoint and status use the same feature predicate; the shared native mission lane follows cognitive-mission availability. Image dispatch accepts the trusted injected Gateway route rather than requiring a duplicated URL, while keeping the image price, authorization and durable receipt checks. Explicit opt-outs, scoped credentials, durable database, and storage policy remain effective.
