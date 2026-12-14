# AION — código ainda necessário

Recorte da main em 13/12/2026 com a exportação da Fase 07. [Roteiro de validação separado](roteiro-validacao-00-10.md). Esta lista distingue trabalho de engenharia de credenciais, autorização e comprovação hospedada. As cinco branches secundárias consultadas estavam contidas na main. Os blocos em docs/proposals são propostas arquivadas, não módulos executáveis.

## Prioridade de implementação

1. Concluir a jornada de uma conta real, do chat à entrega assíncrona e à recuperação em outro aparelho. Tratar indisponibilidade, erros recuperáveis e acesso a arquivos anteriores.
2. Conectar os provedores com autorização explícita, escopo limitado, orçamento e recibos persistentes. Integrar pesquisa, geração de PDF e Drive em uma missão retomável.
3. Fechar a operação contínua com recuperação, telemetria, rotinas, controles de acesso, experiência móvel e restauração.

## Lacunas por fase

| Fase | Código pendente ou cobertura limitada |
| --- | --- |
| 00–01 | A base existe. O principal bloqueio conhecido é configurar os ambientes isolados, OAuth, banco e limites dos fornecedores. Não há justificativa para reescrever autenticação antes da validação. |
| 02–03 | Conectar recuperação de arquivos e memória ao fluxo integral do chat entre dispositivos. Cobrir preferências corrigidas, proveniência e exclusão na recuperação. O exportador atual lê segmentos inline. Referências privadas externas exigem leitor autenticado. |
| 04 | Expandir as missões além das operações locais de histórico. Integrar planejamento e replanejamento por objetivo, dependências, prazos, prioridades e execução autorizada com reconciliação de efeitos incertos. Completar janelas de recuperação ainda limitadas. T13 requer ambiente privado, não outro executor. |
| 05 | [Busca com cotação e consentimento](phase-05-search-delivery.md) integrada ao painel, ainda desligada. Completar conciliação de custos incertos com comprovantes externos e síntese baseada nas fontes. Conectar OAuth, renovação, revogação e recibos de Drive, Docs, Sheets e GitHub. Expandir para Gmail, Calendar e Contacts conforme escopos concedidos. |
| 06 | Ligar a seleção ao contexto autorizado de uma tarefa. Persistir evidências autenticadas de aprovação, permissões mínimas, utilidade e custo. As 78 origens registradas não ativam skills. |
| 07 | A fila atende exportação de respostas completas em DOCX, PDF e JSON. Estender ao restante dos formatos e uploads, incluir visualização e biblioteca por projeto, quotas e coleta de objetos órfãos. Implementar renderização incremental para saídas maiores que uma invocação. Conectar os adaptadores reais de imagem, Drive e Runner e o encadeamento de pesquisa até a entrega. Manter OCR e Python fechados até a aprovação do isolamento e do fornecedor. |
| 08 | Concluir os ambientes Business, Creative, Code e Personal, projetos compartilhados com isolamento de Personal, configurações, voz sob demanda, atualização segura da PWA e notificações consentidas com alternativas. |
| 09 | O briefing com consentimento tem caminho de entrega no chat. Faltam integrar monitoramento autorizado, limites proativos, alertas e métricas operacionais. Automatizar backup e restauração coordenados de PostgreSQL, Blobs e diário com reconciliação pós-snapshot. |
| 10 | Automatizar rastreabilidade do build aprovado, verificação do SHA publicado, procedimentos de rollback e registro das evidências de release. Não publicar automaticamente um candidato sem validação. |

A presença de um módulo não comprova disponibilidade hospedada. Atualizar este quadro quando houver mudanças na main e separar defeitos encontrados em validação de funcionalidades ausentes.
