# AION — próximos passos por fase

O Blueprint continua sendo a referência normativa. Reusar cenários e utilitários de outros repositórios somente se respeitarem os contratos do AION. Este quadro descreve evidência e pendências; não libera publicação, gasto, novos fornecedores ou permissões.

| Fase | Estado e evidência | O que falta para fechar |
| --- | --- | --- |
| 00 — Homologação | Inventário e documentação no repo. | Confirmar modelos, Gateway, quotas/custos, OAuth, Netlify e plano de reversão com os ambientes reais autorizados. |
| 01 — Fundação | Fundação e migrações implementadas; validação de CI já registrada. | Confirmar entrada/recuperação de conta, controles críticos e sessão no ambiente privado hospedado. |
| 02 — Núcleo | Chat, diário e recuperação com testes locais de concorrência e falha. | Golden set com modelos reais, custo e recibo verificáveis, dois aparelhos, latência e entradas/saídas extensas no ambiente hospedado. |
| 03 — Memória e projetos | Projeto e histórico privado têm cobertura local; integridade do armazenamento tem teste isolado. | Validar isolamento em jornada integrada, retenção/recuperação de arquivos, consistência Banco/Blobs e memória entre aparelhos. |
| 04 — Rotinas | T10 em produção anterior com worker desligado; retomada e perda de worker provadas localmente. T11 ganhou comparador determinístico na main. | Persistir condição e contador com lock e outbox; completar T12 (janela, coalescência e atraso); provar operação com app fechado em ambiente privado hospedado. |
| 05 — Integrações | Contrato puro da 5A separa fontes disponíveis de pesquisa indisponível e data da consulta de data de publicação. Nenhum adaptador ativo por esta entrega. | Integrar busca aprovada via Gateway, orçamento e recibos; validar Drive/Docs/Sheets e GitHub com consentimento e escopos; depois Gmail/Calendar/Contacts com gates próprios. |
| 06 — Skills | Catálogo Olympus é referência de origem, não prova de homologação do AION. | Registry com versão, hash, evidência e escopo; reaproveitar metadados sem instalação; validar as essenciais antes de liberar as demais. |
| 07 — Artefatos | Teste adaptado do Zeus cobre corrupção de mesmo tamanho e isolamento no armazenamento privado local. | Gerar e reabrir ZIP/PDF e demais formatos aprovados; ligar manifesto, Blobs privado, validação de MIME, autorização e entrega integrada. |
| 08 — Interface, voz, notificações | Preservar interface e personalidade aprovadas. Casos de reconexão, histórico e download do Zeus são referência de teste somente. | Validar fluxo da interface no Safari/iPhone e em dois aparelhos; STT/TTS sob demanda com fallback e notificações consentidas, sem Live Talk. |
| 09 — Operação | Provas locais de retomada podem ser reaproveitadas como ponto de partida, não como certificação. | Backup/restauração Banco e Blobs com diário, reconciliação e zero duplicação; medir custo, latência e repouso/briefing da própria plataforma. |
| 10 — Release | Estrutura de revisão do Zeus serve como checklist; nenhum gate final do AION foi declarado cumprido. | Rodar aceite integrado na árvore exata, validar ambiente de publicação e reversão, reconciliar falhas e obter autorização para publicar. |

## Precedência do próximo trabalho

1. Entregar T11 e T12 pelo scheduler/queue nativos (F04), sem habilitar produção.
2. Preparar a busca 5A com os [cenários de evidência do Zeus](https://github.com/barbozafelipe2-sketch/zeus-proxy/blob/b2e55749da2d13a1c51c2ae53a703a36c9d8682d/tests/current-web-voice-text.test.mjs); reutilização de casos, não de provedor, Live Talk ou orquestrador.
3. Seguir o Blueprint nas demais fases. Checar os requisitos de publicação só com provas do próprio AION.
