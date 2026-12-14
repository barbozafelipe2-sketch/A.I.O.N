# A.I.O.N. · Homologação 4/5 · 14 de dezembro de 2026

Base 6b33e67854a885794c94fdc9cfe7e6b534279ace mais as alterações deste commit. Reconstrução local pelo arquivo 528bbf7 e pelos 99 caminhos do delta GitHub. Originais dos arquivos editados conferidos com a referência da main. Node 24.24.0 e dependências do lockfile instaladas com npm ci. Sem publicação.

## Evidências locais

- Lint, typecheck, build Vite e verificação de whitespace concluídos. A primeira execução encontrou quatro erros de lint e 19 de tipos.
- 466 testes em 90 arquivos de unidade, contrato e skills passaram após incluir no cenário de piloto as condições de staging e autenticação exigidas pelo servidor.
- 178 testes de integração passaram no comando Vitest com PostgreSQL descartável, migração aplicada duas vezes e fontes das 78 skills conferidas no revisionamento fixado. As 79 verificações relacionadas às fontes medem integridade e seleção, sem ativação. Cinco casos condicionais ficaram fora desse comando. Três são entradas auxiliares de subprocessos. Os outros dois passaram em bancos separados, briefing diário e restauração de projeto com pg_dump e pg_restore do PostgreSQL 17.
- 17 testes Node passaram incluindo os três de Chromium para recuperação de sessão, histórico do chat e projetos com prova de missão. O cenário de projetos usa dados simulados e não carrega CSS. As 15 reexecuções de testes já contabilizados no roteiro de restauração não entram no total.
- Total de 663 aprovações locais. Os scripts de recuperação privada e Runner foram exercitados somente no modo plan com dados sintéticos.

## Regressões

O novo teste de aprovação em PostgreSQL detectou a ausência do valor inicial de consumed_cost_microusd. A correção grava zero. O teste de imagem usa provedor e Blobs simulados e valida alteração de parâmetros, duas confirmações concorrentes, uma única cobrança, recuperação e orçamento insuficiente. O de Drive recusa sessão ou artefato alterado. A missão que falha por saldo antes da reserva agora aciona o tratamento de espera. As respostas Google passam por validação de estrutura. Os testes de revisão distinguem tarefa ativa e encerrada. Os testes de histórico exigem privacidade de conteúdo diferido e cache privado.

## Pendências antes de produção

1. Validar sessão Google e escopos por serviço, revogação e entrega real na pasta privada. Conferir geração e cobrança real por imagem.
2. Executar o piloto hospedado com aplicativo fechado, confirmar recibo único e observar a operação prolongada e as interrupções do Blueprint.
3. Ensaiar restauração integral de uma cápsula com Blobs e diário em destino isolado. Conferir quarantine.verified e conciliar pendências antes de qualquer promoção.
4. Validar no Safari físico voz, layout, teclado, notificações e retorno após desconexão. Validar o Runner apenas com aprovação própria de custo.
5. Confirmar CI remoto e confrontar selo, bundle e SHA da publicação aprovada na etapa 5. A evidência local não atesta a versão hospedada.
