# Convergência de investigação — A.I.O.N. / Sentinela

Referência comparativa: `barbozafelipe2-sketch/netlify-gateway-agent` em
`dfc944d20f3401666612168509a95f781768cbcf`. Base AION `637dc63`.
Escopo aprovado: aproveitar as seis capacidades, não substituir a arquitetura
do Blueprint, instalar ferramentas externas ou criar outro serviço/worker.

| Capacidade | Caminho efetivo no AION | Evidência e limite |
|---|---|---|
| Repositório | `aion_investigate_repository`: metadata, árvore paginada, arquivo/linhas, lote, grep e search literais. | Fixa repo e SHA da leitura inicial, verifica blob SHA, exclui caminhos sensíveis/symlinks, confere grant/sessão/lease antes/depois. Sem Agent Runner, sem escrita. Limites de payload e arquivos maiores explicitados. |
| Pesquisa iterativa | `aion_open_public_source` escolhe URLs reais da pesquisa/página vinculada, pode seguir links efetivamente observados. | GET HTTPS DNS-pinned, sem credenciais, redirects, formulários, host privado ou bypass de recusa. Não inventa fonte. Sem Gateway adicional ou Browserbase adicional neste caminho. |
| Skills | `aion_investigate_skill`: catálogo nativo/condicional/referência (78 origens), busca, guia curado, metodologia e checklist associados. | Instruções locais são dados, não execução. Fonte Olympus original somente com revisão compatível, leitor confiável e aprovação; sem leitor runtime configurado a resposta é SOURCE_REVIEW_REQUIRED, não conteúdo inventado. |
| Memória | `aion_investigation_memory` registra objetivo, próximos passos, achados e respectivas linhas efetivamente observadas. | Nota persistida no mesmo escopo da tarefa, não na memória pessoal global. Hipótese do modelo não é prova. |
| Continuidade | Mesmo ChatExecutor, outbox, worker e Postgres; cada decisão concluída registra proposta, resolve etapa em próxima invocação e persiste recibo. | Modelo selecionado mantido; chat comum continua com seis decisões. Investigação produtiva usa limite técnico de 120 decisões, reserva síntese, cessa quando quatro etapas deixam de produzir evidência. Sessão/consentimento continuam válidos por sua política; não há repetição de solicitação idêntica nem replay de leitura ambígua. |
| Cobertura | Contexto compacto de cobertura derivado de recibos e linhas reais, com nota mais recente e resultados recentes; rodapé factual de investigação de repositório. | Metadata, busca literal, arquivo fragmentário e nota não contam como leitura integral; lacunas, truncamento e falta de teste runtime são explícitos. |

## Validação
- Testes unitários dedicados ao catálogo/argumentos, escopo, recusa, hash,
  paginação, lote, pesquisa, leitor HTTPS, skills, memória, cobertura,
  reabertura de recibos e deduplicação.
- Fixture PostgreSQL no CI: chat com modelo manual selecionado, novo executor
  em cada wake, passagem além de seis decisões, todas as operações GitHub,
  duplicata deliberada sem refetch, notas, skills e uma única mensagem final.
- Execução hospedada (OAuth, consultas reais e performance/custo por
  investigação) continua dependente da publicação e validação do titular.
  Nenhuma chamada de modelo ou serviço pago foi disparada durante o reparo.

A implementação não concede acesso a um outro repositório pela proposta do
modelo, nem amplia consentimento de arquivo específico para árvore inteira.
A seleção de modelos, autorização de escrita, fila, journal, controle de
cancelamento, isolamento e transporte existentes permanecem canônicos.

A telemetria `chat.investigation.tool` registra apenas o ID de tarefa,
categoria de ferramenta e status confirmado do recibo, sem URLs, paths,
queries, credenciais ou dados do repositório. O usuário pode validar a
operação no deployment correto sem depender de uma alegação de sucesso
na resposta do modelo.
