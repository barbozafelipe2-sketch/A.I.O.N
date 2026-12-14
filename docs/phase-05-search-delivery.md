# Fase 05A — pesquisa pública e arquivos privados

O painel no chat recebe uma consulta escrita expressamente pelo titular. O pedido de cotação não chama o fornecedor. O HMAC vincula conta, sessão, consulta normalizada, endpoint, versão, tarifa, teto, operação e expiração em dois minutos. A confirmação exige CSRF e autenticação recente. O identificador é de uso único. Não há reenvio automático. Nenhum trecho do histórico, anexo, contexto de projeto ou localização é anexado.

O servidor consulta o controle de despacho, cria uma tarefa PUBLIC_SEARCH, reserva o teto diário e mensal e limita a cotação ao máximo de uma missão. O custo é uma estimativa baseada no consumo e nas chamadas declaradas pelo fornecedor. Não equivale à fatura dele. O diário independente e o ledger distinguem o valor estimado e uma operação incerta. Se o fornecedor não confirmar o consumo, a reserva e o bloqueio de execução permanecem até conciliação. A recuperação pelo painel só conclui operações interrompidas com recibo confirmado no diário. Um recibo ausente ou incerto precisa de conciliação externa.

O painel mostra as vinte pesquisas mais recentes. Os resultados guardam apenas referências sanitizadas em Blobs privados, sem a resposta textual livre do provedor. O vínculo com o chat é pelo painel, sem inserir conteúdo externo no contexto do modelo. O usuário pode solicitar PDF, DOCX ou JSON das fontes quando o módulo de arquivos está disponível. São listas de fontes. Não há síntese automática, envio ao Drive, geolocalização ou pesquisa alternativa.

## Configuração futura

Nenhuma variável foi ativada. A composição atual exige o site aion-agent, APP_ENV de produção, os controles existentes de executor, Gateway, diário e despacho pago, mais AION_SEARCH_ENABLED e AION_SEARCH_HOMOLOGATED. A origem OPENAI_BASE_URL deve coincidir com AION_HOMOLOGATED_GATEWAY_URL. Usar exclusivamente o segredo de Gateway do servidor. AION_SEARCH_TARIFF recebe JSON com os campos de GatewaySearchTariff em src/server/integrations/search/gateway-search-quote.ts. O slot terra deve corresponder ao modelo configurado e à AION_PRICE_VERSION. Não cadastrar preços fictícios. A compatibilidade com Responses e o cálculo real precisam de homologação isolada antes da liberação.

## Validação pendente pelo titular

- [ ] Cotar e cancelar sem despacho ou reserva. Alterar texto, sessão, tarifa e prazo e verificar rejeição.
- [ ] Confirmar simultaneamente duas vezes e comprovar uma única chamada e uma cobrança.
- [ ] Recusar cartão de preço inválido, falta de saldo, controle desligado e ausência de reautenticação.
- [ ] Simular perda da conexão antes e depois do recibo. Recuperar apenas o comprovado, sem repetir a busca.
- [ ] Verificar a estimativa contra o recibo do fornecedor e separar casos de custo desconhecido, excedente e ausência de fontes.
- [ ] Reabrir em outro aparelho, negar acesso cruzado e conferir links e arquivos Word, PDF e JSON.
