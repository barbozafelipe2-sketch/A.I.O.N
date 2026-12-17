# Revisão de fontes privadas no chat

A seleção de trechos usa o upload privado e a verificação de CHAT_TEXT já existentes. A revisão não inicia uma chamada ao modelo. O botão Anexar parte cria uma cópia privada do trecho e o usuário envia a pergunta separadamente. A cópia tem identidade própria e ocupa quota. Excluir o original não exclui cópias. Enquanto a revisão permanecer aberta, selecionar uma parte já copiada reutiliza seu ID.

## Ativação

Para documentos binários, habilitar AION_DOCUMENT_TEXT_PREVIEW_ENABLED=1 somente depois de validar armazenamento privado, biblioteca de artefatos e empacotamento do worker com Node 24. PDF também depende de AION_PDF_TEXT_PREVIEW_ENABLED=1. Remover a nova variável desliga a rota adicional. O fluxo anterior de prévia de PDF continua independente. Para anexar é necessário o chat com fontes privadas habilitadas.

POST /api/v1/artifacts/:id/document-text-preview exige sessão e CSRF. O serviço confere o escopo da conta e a versão após extração. Limite de entrada de 2 MiB, saída de 512 KiB em UTF-8, respeitando também os limites do codec. A versão precisa ser PDF, DOCX, XLSX ou PPTX e passar pela inspeção do conteúdo. Planilhas usam a representação de células do codec. Imagens e OCR ficam fora da extração. Para TXT/MD de até 512 KiB, a seleção usa o arquivo local após comparação do SHA-256 com o upload verificado.

## Aceite hospedado

1. Verificar recusa sem sessão, sem CSRF, com arquivo de outro escopo e com a variável desligada.
2. Enviar cada formato, revisar o texto, anexar uma parte e enviar uma pergunta. Conferir a versão e o conteúdo com o recibo do worker.
3. Repetir a seleção na mesma revisão e conferir que o ID permanece o mesmo. O chat aceita até quatro fontes com soma de 12.000 bytes. A seleção é manual e não executa uma síntese automática de todas as partes.
4. Confirmar que os motivos de indisponibilidade do Runner mantêm a lista de missões legível sem liberar despacho pago.
