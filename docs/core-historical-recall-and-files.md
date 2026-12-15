# Fechamento do código de histórico e arquivos da 2/7

Com AION_SUMMARY_CHAT_RECALL_ENABLED=1, o cérebro pode usar trechos de até
três fontes relevantes da mesma conversa e projeto, sempre anteriores ao
pedido. A busca prefere mensagens/segmentos íntegros e usa consolidações
válidas para preencher o restante. Cada mensagem pode ocupar só uma vaga,
mesmo quando vários segmentos dela correspondem à consulta. A seleção lexical
é limitada; não cria embeddings nem
faz consultas a outro fornecedor. Validade, conteúdo e faixa de origem são
reverificados no permit da chamada normal de chat, sem custo extra de
ferramenta. As mensagens com os trechos são dados históricos, não comandos.
A resposta pode sintetizar os trechos em linguagem natural. Para vincular
uma síntese a uma única consolidação extrativa existente, a pessoa pode usar
`[[summary:<uuid>]]` no pedido, sempre com o próprio escopo. Com
`AION_SEMANTIC_SUMMARY_CONFIRM_ENABLED=1`, o dono pode confirmar essa resposta
por `POST /api/v1/memory/synthesis` (conversationId, projectId opcional,
baseSummaryId, answerId e confirm=true). Exige prova da seleção original,
resultado completo e cobrança conciliada; grava uma nova versão auditável,
sem substituir o extrato e sem nova chamada ao modelo. A prova é de uma síntese dos trechos selecionados, não de leitura integral da conversa. Corrigir uma origem
ou a resposta invalida a síntese correspondente.

O endpoint de arquivos do projeto agora aceita também binários que já
possuam upload privado READY, versão atual, MIME detectado e manifesto
verificável. A conta e o projeto ativo precisam coincidir. Entrega como
anexo, sem preview ativo. Arquivos sem manifesto local, incluindo referências
externas, exigem importação ou adaptador autorizado; não há proxy genérico.

Nenhuma flag ou deploy é alterado. Homologar separadamente escopo entre
projetos, origem invalidada antes da chamada, arquivos em quarentena, hash
inválido, áudio e outros MIME e recuperação após fechar o app.
