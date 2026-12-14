# Fase 07 — Manifesto de artefatos (F07-001)

Primeiro bloco incorporado como contrato local. A [auditoria das propostas](proposals/README.md) descreve os blocos seguintes e preserva o original.

- O manifesto V1 valida nome, tipo MIME declarado, tamanho, hash e referência da tarefa. Acima de 256 entradas, rejeita o envelope completo sem cortar o fim.
- Repetições idênticas são deduplicadas. Se um ID tiver conteúdo ou metadados diferentes, inclusive a tarefa de origem, o ID não é projetado para entrega.
- O verificador local compara bytes já lidos, tamanho, MIME observado separadamente pelo chamador e SHA-256. Ele não detecta MIME, autentica usuário, abre arquivo ou concede download.
- Um item projetado pelo manifesto é elegível apenas por metadados; o armazenamento e a entrega têm de verificar integridade e autorização novamente.

Verificação local: 10 testes de contrato e TypeScript estrito. Não houve instalação de pacotes, publicação, upload real ou download hospedado.

A integração posterior dos formatos está descrita abaixo. Os resultados anteriores não cobrem essa integração.

## F07-002 — geração local de CSV e JSON

Fixtures geraram CSV com CRLF e JSON determinístico em memória, com tamanho e SHA-256 calculados sobre os bytes UTF-8 finais. A saída tem teto durante a montagem. Campos textuais que seriam interpretados como fórmula são rejeitados; dados numéricos permanecem numéricos. JSON não executa getters ou conversões customizadas e rejeita estruturas fora dos limites sem devolver arquivo parcial. Sem dependências novas, upload, download ou deploy.

## F07-008 — planejamento local de produção em etapas

O planejador retoma somente o prefixo contíguo de recibos, vinculando produção, etapa, entrada e saída anterior. Duplicatas idênticas não são contadas duas vezes e uma divergência no prefixo confirmado bloqueia o próximo passo. Trata recibos de outras produções ou de entradas antigas como não aplicáveis. O servidor que integrar deve passar somente recibos persistidos e autorizados: o contrato local não autentica, não aciona fila e não prova retomada hospedada.

## F07-003 a 007 — candidato de servidor, desligado por padrão

Execução prevista em Node 24. Manter AION_F07_ARTIFACTS_ENABLED desligada até validar as dependências, empacotamento dos workers, limites de armazenamento e autenticação em ambiente isolado. O servidor requer sessão ativa e PostgreSQL. POST exige x-csrf-token da sessão. O escopo inicial inclui apenas tarefas pessoais do usuário em RUNNING ou COMPLETED, sem pausa ou cancelamento.

POST /api/v1/artifacts aceita JSON com id (UUID novo do artefato), taskRef (UUID de tarefa), name (nome e extensão), kind, source e value. O cliente deve guardar o pedido original para retomada. Para source upload, value contém base64 canônico sem prefixo. Para generate, usar os valores abaixo.

| kind | Entrada para geração | Leitura |
| --- | --- | --- |
| pdf | Lista de parágrafos em caracteres latinos básicos | PDF.js, texto de até 200 páginas, sem OCR |
| docx | Lista de parágrafos | Mammoth, texto simples |
| pptx | Lista de até 80 textos, um por slide | Texto dos slides em ordem numérica das partes |
| xlsx | Matriz de até 10.000 linhas e 26 colunas de texto, booleanos ou números | Células por parte e linha, sem cálculo, formatação ou conversão de datas |
| zip | Lista de até 64 objetos com name e text, arquivos TXT, MD e JSON | Lista de nomes após conferir os membros |
| csv | Objeto com columns e rows | UTF-8 com estrutura e limites de campos |
| json | Valor JSON | UTF-8 analisável |

GET /api/v1/artifacts/:id devolve o manifesto do item. Acrescentar /text para leitura ou /download para anexo privado. Nenhum link público é emitido. JSON, CSV e os textos extraídos continuam sendo dados não confiáveis. PDFs digitalizados podem não ter camada textual. A detecção de formatos não substitui antivírus.

Tetos operacionais desta rota: 5.700.000 bytes de pedido, 4 MiB de arquivo, 500.000 caracteres na extração, 256 entradas ZIP e 16 MiB descompactados. O worker tem prazo de 12 segundos por chamada e limite de heap principal de 192 MiB. Esses limites não isolam memória nativa ou o sistema operacional. Documentos válidos fora do subconjunto podem ser recusados. Fórmulas em planilhas, vínculos externos do Office e arquivos aninhados não são suportados. O formato XLSX usa OOXML direto e SAX em lugar do ExcelJS. PptxGenJS 4.0.0 usa override de image-size 2.3.0, combinação ainda sem validação de compatibilidade.

A análise npm audit --omit=dev dos dois lockfiles apontou 13 alertas em cada conjunto (6 altos, 6 moderados e 1 baixo). Nenhum novo nome de pacote apareceu no relatório. Não considerar o conjunto homologado. Verificar advisories e licenças antes de publicar.

## F07-008 — recibos e retomada

A mesma requisição com o mesmo ID e conteúdo retoma o prefixo confirmado. Alterar o conteúdo exige novo ID. Entradas de documentos são divididas em grupos de 16 parágrafos e relidas por hash. O servidor consolida e reabre o arquivo antes de emitir a versão final. A gravação do manifesto final e do último recibo ocorre na mesma transação. Os dados de conteúdo ficam em Blobs privados. Os recibos de etapa ficam em audit_events. A retomada depende do reenvio do pedido. A renderização final ocorre em uma chamada. O consumidor descrito abaixo cobre exportações do chat. Outros pedidos ainda exigem reenvio. Falhas entre a gravação do blob e o recibo podem deixar objetos sem referência. Definir retenção, coleta e quota por conta antes da produção.

## F07-009 — integrações condicionadas

O código de imagem, Runner e entrega de PDF no Drive de teste aceita adaptadores internos. Sem adaptador homologado, a operação é recusada. A implementação do provedor deve reservar custo, vincular escopo e operação, controlar credenciais e reconciliar o recibo. Nenhuma rota recebe adaptadores ou autorizações do cliente. O Runner requer ambiente isolado, escopo de arquivos, cancelamento, PR aberto e revisão. Não há merge ou deploy automático. Python e OCR estão desligados.

Não foram executados testes desta rodada. Faltam conexão real com os provedores aprovados, fluxo de pesquisa até o Drive, validação da exportação do chat e da fila, validação de arquivos hostis, reabertura, retomada sob interrupção e prova hospedada de isolamento entre contas.

## Exportação de respostas completas

O chat exibe Exportar resposta para uma mensagem completa da IA, da versão atual, quando a sessão confirma o recurso. Formatos disponíveis nesse fluxo são Word, PDF e JSON. JSON mantém o texto integral. A geração de PDF recusa caracteres fora do subconjunto da fonte. A interface não promete sucesso antes de existir arquivo pronto.

As três opções AION_F07_ARTIFACTS_ENABLED, AION_F07_CHAT_EXPORT_ENABLED e AION_ROUTINE_SWEEP_ENABLED devem valer 1 em Node 24, fora do piloto T13. Exige controle de despacho ativo, conta do proprietário e ambiente com armazenamento privado. Nenhuma opção foi ligada nesta entrega.

GET e POST em /api/v1/artifacts/chat/{messageId}/{formato} consultam e solicitam a exportação. O POST exige CSRF. A chave da outbox inclui usuário, mensagem, versão e formato. O servidor reconstrói o texto a partir dos segmentos íntegros e ordenados da tarefa, sem usar o preview da tela. Esse fluxo admite até 450 mil caracteres em segmentos inline, sujeito aos limites do formato. Falta de conteúdo ou de acesso bloqueia a geração.

O agendador de rotinas consome no máximo uma exportação por ciclo de 15 minutos, com reserva de três minutos e até quatro tentativas. Após retornar, reabrir Exportar resposta e escolher o mesmo formato. Uma exportação sem sucesso depois do limite exige revisão. Não há novo agendador. Publicação, credenciais, capacidade de execução no tempo máximo da função e provas do ciclo com o app fechado permanecem pendentes.
