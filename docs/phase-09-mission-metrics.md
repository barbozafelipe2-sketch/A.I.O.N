# Fase 09 — métricas por missão

Adaptação do bloco F09-003 do arquivo de propostas. O resumo mede as missões concluídas na janela de início inclusivo e fim exclusivo, contando tentativas em separado. O p95 usa nearest-rank; sem amostra não inventa valor. Somente custos confirmados entram. Se faltam tentativas ou valores, o total fica desconhecido em vez de virar zero. Registros conflitantes ou sem vínculo são rejeitados.

O endpoint autenticado de operações lê do PostgreSQL as tentativas diretas da missão e as de chats filhos no mesmo escopo. Os custos confirmados vêm do ledger. Os tokens ficam desconhecidos porque ainda não há uma fonte persistida por tentativa. A existência desse caminho não comprova execução hospedada.

Provas deste bloco: quatro testes locais com dados sintéticos e TypeScript estrito. Continuam abertos: amostras reais, briefing autorizado, teste de repouso de 24 h e restauração integrada de banco e objetos.

O avaliador local de repouso exige uma janela exata de 24 horas. Com as rotinas desligadas, qualquer despacho observado reprova. Com elas ligadas, só passam tentativas vinculadas a eventos aprovados pelo backend. Um diário incompleto ou um vínculo sem prova torna a avaliação inconclusiva; não se declara repouso só porque não há linhas. Os quatro testes desse avaliador usam registros sintéticos. O teste hospedado de 24 h ainda não foi executado.
