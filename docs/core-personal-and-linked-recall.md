# 2/7: memória confirmada no chat e arquivos históricos

Preserva a execução de projetos já integrada em 98d5524. O Main Chat pode
usar até quatro memórias pessoais ou de experiência confirmadas, com
`AION_PERSONAL_MEMORY_ENABLED=1` e `AION_PERSONAL_CHAT_RECALL_ENABLED=1`.
Para chat de projeto, a opção é separada:
`AION_PROJECT_LINKED_RECALL_ENABLED=1` e `AION_PROJECT_CONTEXT_ENABLED=1`
além da memória pessoal e dos portões do projeto. Somente memórias
individualmente vinculadas ao projeto e com origem íntegra entram no
contexto. O permit pago confere de novo os vínculos, versões e origem da
seleção. A remoção antes do permit impede o envio daquele contexto. Os
dados entram como memória histórica, sem autoridade de instrução.

A rota `GET /api/v1/projects/:id/artifacts/:artifactId/content` completa
o acesso autenticado ao texto histórico pela própria biblioteca do projeto.
Usa o leitor de manifesto e escopo existente; não abre o arquivo pelo
leitor global da conta. Conteúdo binário e referências externas não
ganham abertura neste bloco.

Sem alteração nas flags hospedadas. A síntese semântica e a recuperação
assistida de conversas completas ainda exigem integração própria.
