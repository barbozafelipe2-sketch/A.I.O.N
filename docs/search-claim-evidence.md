# Evidência por trecho em pesquisa pública

O AION conserva somente citações cujas URLs passaram pela projeção de evidência. Os offsets retornados pelo Gateway podem vincular a URL ao trecho correspondente, mas não provam o conteúdo. Para um excerto textual devolvido pelo provedor, o AION exige uma frase inteira igual ao trecho exibido, a mesma URL e um hash do excerto; o texto bruto desse excerto não é guardado nesta projeção. Ausência ou divergência não é refutação, e correspondência literal não é confirmação factual.

Por padrão não se exige extensão de resposta: as citações por trecho continuam disponíveis conforme os offsets fornecidos. `AION_SEARCH_PROVIDER_EXCERPTS=1` solicita `web_search_call.results` dentro da chamada existente, sem aumentar o teto de chamadas ou abrir URLs no servidor. Ligue somente após homologar o contrato dessa resposta no Gateway do site. Sem excerto compatível, a interface informa a ausência de conferência literal. Não há nova chamada paga, segunda execução implícita, nem promoção de resultados antigos sem comprovantes.

Referências do contrato: [busca na Responses API](https://developers.openai.com/api/docs/guides/tools-web-search?api-mode=responses) e [schema de Responses](https://developers.openai.com/api/reference/resources/responses).
