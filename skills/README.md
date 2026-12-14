# Fase 06 — catálogo e revisão de skills

O [Blueprint, capítulo 14](https://docs.google.com/document/d/10cX74komZwznyKc2EQlDMCnwbUymMzvAv-N8TSDjpfY/edit) define 30 skills centrais. O manifesto acrescenta 48 complementares. Os rótulos TESTED e DOCUMENTED pertencem ao Olympus. Todas as 78 permanecem PENDING no AION, sem concessão de permissões.

## Origem e seleção

Os 78 arquivos foram conferidos na [revisão Olympus](https://github.com/barbozafelipe2-sketch/skill/tree/476233bafba23c575e2043508d53ce64a9d2eaf0). Cada entrada fixa caminho, revisão, identificador do blob Git e SHA-256. Uma versão editorial desconhecida permanece nula.

O módulo selection sugere candidatos por tipo de tarefa, com até 12 IDs distintos e sem execução. As complementares exigem pedido explícito. Pesquisa rápida e profunda são mutuamente exclusivas. A seleção não substitui controles nativos nem cria outro executor VIGIA.

O módulo source-review lê apenas a revisão fixa e devolve metadados. O adaptador público não envia credenciais. O leitor privado usa a API GitHub com credencial de servidor restrita a Contents read, sem redirecionamento. Não há integração automática ao chat. O cache local retém apenas provas de integridade, compartilha leituras simultâneas e descarta falhas. Os contadores medem leituras e bytes, sem estimar o custo de inferência.

## Verificação reproduzível

Execute `npm exec -- vitest run tests/skills`. Para verificar também as origens, use uma cópia local da revisão acima em `AION_OLYMPUS_CHECKOUT` e execute `npm exec -- vitest run tests/integration/skill-sources.test.ts`. A verificação de 13/12/2026 leu 673.642 bytes na primeira passagem, zero na segunda e recusou 78 cópias adulteradas.

## Homologação

O módulo essential-review lista três cenários por essencial. Cada chave é formada pelo ID da skill, uma barra e o nome do cenário. O avaliador exige referência de licença e resultado para a revisão exata. Os testes do avaliador usam exemplos sintéticos. Um revisor precisa autenticar e conferir os relatórios e a licença antes de qualquer decisão. O módulo não altera o manifesto nem ativa skills.

VIGIA deve usar a fila nativa. ÂNCORA exige isolamento por projeto. Automatizador Seguro só pode auditar. Orçamento deve usar o ledger AION em lugar das tabelas Zeus. A defesa contra injeção deve tratar o conteúdo como dados. Guardião de Segredo exige varredura local. Prova de Execução só pode verificar evidências.

Faltam os relatórios funcionais individuais, pareceres de licença, adaptação das outras 23 centrais, medição de utilidade e custo em uso real e homologação antes da ativação. O leitor privado ainda não foi validado em produção.
