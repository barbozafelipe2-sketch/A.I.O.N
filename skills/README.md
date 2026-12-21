# Fase 06 — catálogo e revisão de skills

O [Blueprint, capítulo 14](https://docs.google.com/document/d/10cX74komZwznyKc2EQlDMCnwbUymMzvAv-N8TSDjpfY/edit) define 30 skills centrais. O manifesto acrescenta 48 complementares. Os rótulos TESTED e DOCUMENTED pertencem ao Olympus. Todas as 78 permanecem PENDING no AION, sem concessão de permissões.

## Origem e seleção

Os 78 arquivos foram conferidos na [revisão Olympus](https://github.com/barbozafelipe2-sketch/skill/tree/476233bafba23c575e2043508d53ce64a9d2eaf0). Cada entrada fixa caminho, revisão, identificador do blob Git e SHA-256. Uma versão editorial desconhecida permanece nula.

O módulo selection sugere candidatos por tipo de tarefa, com até 12 IDs distintos e sem execução. As complementares exigem pedido explícito. Pesquisa rápida e profunda são mutuamente exclusivas. A seleção não substitui controles nativos nem cria outro executor VIGIA.

O módulo source-review lê apenas a revisão fixa e devolve metadados. O adaptador público não envia credenciais. O leitor privado usa a API GitHub com credencial de servidor restrita a Contents read, sem redirecionamento. Não há integração automática ao chat. O cache local retém apenas provas de integridade, compartilha leituras simultâneas e descarta falhas. Os contadores medem leituras e bytes, sem estimar o custo de inferência.

## Verificação reproduzível

Execute `npm exec -- vitest run tests/skills`. Para verificar também as origens, use uma cópia local da revisão acima em `AION_OLYMPUS_CHECKOUT` e execute `npm exec -- vitest run tests/integration/skill-sources.test.ts`. A verificação de 13/12/2026 leu 673.642 bytes na primeira passagem, zero na segunda e recusou 78 cópias adulteradas.

## Ligação à execução (gate)

O módulo `execution` liga a seleção ao contexto autorizado de uma tarefa: para cada skill candidata, ele exige evidência de homologação aprovada (`skill_versions` com status APPROVED, `approval_ref` e as `granted_permissions` registradas na aprovação — migração 0005) cobrindo todas as permissões pedidas pela tarefa, e devolve somente o conjunto autorizado, com as permissões mínimas pedidas. Toda decisão — autorizada ou negada — é persistida como evidência em `audit_events` (tipo SKILL_AUTHORIZED/SKILL_DENIED, só metadados seguros) e o custo medido de um uso autorizado entra no `cost_ledger` (categoria `skill:execution`). Sem evidência aprovada, a skill permanece desabilitada e a recusa fica registrada: hoje nenhuma das 78 origens tem linha APPROVED, portanto o gate nega tudo — por dado, não por trava escondida. O gate não carrega conteúdo de skill nem executa nada; os controles nativos seguem como únicos executores.

## Homologação

O módulo essential-review lista três cenários por essencial. Cada chave é formada pelo ID da skill, uma barra e o nome do cenário. O avaliador exige referência de licença e resultado para a revisão exata. Os testes do avaliador usam exemplos sintéticos. Um revisor precisa autenticar e conferir os relatórios e a licença antes de qualquer decisão. O módulo não altera o manifesto nem ativa skills.

VIGIA deve usar a fila nativa. ÂNCORA exige isolamento por projeto. Automatizador Seguro só pode auditar. Orçamento deve usar o ledger AION em lugar das tabelas Zeus. A defesa contra injeção deve tratar o conteúdo como dados. Guardião de Segredo exige varredura local. Prova de Execução só pode verificar evidências.

### Ensaio de 13/12/2026

Cada laudo de essencial deve declarar `test.scenario` correspondente à chave avaliada. Um relatório apresentado para outro cenário não satisfaz esse requisito. A verificação de campos não autentica a pessoa que emitiu o laudo.

| Essencial | Evidência local | Limite |
| --- | --- | --- |
| VIGIA | routine-claim, vigia-interruptions, vigia-offline | Fila nativa e retomada em PostgreSQL local. Piloto hospedado pendente. |
| Âncora | anchor | Confere proprietário, projeto e versão de referências já consultadas. Requer consulta autorizada pelo servidor. |
| Automatizador Seguro | auditAutomation | Classifica a ferramenta usando a política nativa. Não modifica rotinas. |
| Orçamento e quotas | durable-dispatch e search-accounting | Exercita limites, concorrência e conciliação com cobranças simuladas. |
| Defesa contra injeção | quarantine | Isola conteúdo como hash e tamanho. Não encaminha instruções ao modelo. |
| Guardião de Segredo | scanLocal | Reconhece padrões locais e retém o conteúdo. Ausência de padrão não autoriza exportação. |
| Prova de Execução | verifyArtifact | Compara o arquivo relido com um SHA-256 independente. Não certifica o efeito externo. |

Para as outras 23 centrais, `core-review.ts` especifica três evidências por skill e valida a releitura contra os hashes de referência do revisor. BYTES_VERIFIED comprova correspondência de bytes. Conteúdo, utilidade e correção exigem avaliação independente. Os 23 testes usam dados sintéticos.

Em cinco fluxos predefinidos (retomada, estimativa, conteúdo externo, automação e verificação), as 11 referências esperadas consumiram 97.875 bytes com cache vazio e zero na segunda leitura. A seleção não chamou modelos. Esta amostra não estima custos nem pertinência em tarefas reais.

O catálogo Olympus identifica cinco essenciais como local:custom-skills e duas como zip:conhecimento (orçamento e defesa contra injeção). Essas classificações não demonstram licença. O código nativo permanece separado dos documentos do Olympus. Antes de liberar conteúdo externo, validar direitos por origem, registrar testes independentes na revisão em análise, conferir o leitor privado no ambiente autorizado e avaliar custo e utilidade em uso real. Nenhuma destas verificações locais permite ativação.


## Cobertura operacional real

O catálogo autenticado em Configurações lista as 78 origens com três modos:
adaptador nativo (aprovação explícita e execução), fluxo existente condicional
(reutilização dos executores AION, sem permissão extra), ou referência sem
executor. O estado de origem Olympus TESTED/DOCUMENTED não significa teste
ou autorização no AION. É possível consultar a origem fixada, aprovar ou
revogar a versão e utilizar os adaptadores nativos com entrada delimitada.
O chat selecionado continua usando o modelo escolhido pelo titular, e
somente apresenta skills com aprovação válida.

Além dos nove adaptadores anteriores, quatro contratos nativos têm execução:
**Automatizador Seguro** audita a classificação da ferramenta registrada, sem
executá-la; **Automação de Monitoramento** lê até 20 ocorrências da rotina
do próprio titular e seus estados persistidos, sem agendar ou alterar nada;
**Prompt Injection Defense** coloca texto explícito em quarentena, em rota
privada sem conteúdo/hash de entrada persistido, sem executar instruções;
**Data Analysis** calcula estatística descritiva de até 128 números fornecidos,
sem modelo externo ou interpretação inventada. Os adaptadores de auditoria
de automação e estatística também podem compor missões com grant explícito.

Guardião de Segredo e defesa de injeção não podem ser executados pela rota
genérica, nem pelo modelo. Uma repetição de memória, âncora ou monitoramento
revalida resultado antes de reutilizar o recibo. Os fluxos de pesquisa,
Workspace, artefatos, image e Runner mantêm suas autorizações, dependências
e verificações próprias. O catálogo nunca afirma que todos os 78 executam:
as origens sem adaptação permanecem referência; um fluxo condicional não
prova toda a metodologia da skill. Nenhum teste, rede ou deploy novo foi
executado nesta revisão.
