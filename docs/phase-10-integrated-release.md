# Fase 10 — fechamento integrado, sem publicação automática

Base inicial: adfe3d3 (14/12/2026). As fases 01–09 são executadas em paralelo por outros agentes. Este gate não substitui as respectivas implementações, não altera seus módulos e não aprova automaticamente seus resultados.

## Candidato exato

1. Após os agentes terminarem, obter o HEAD atual de main e confirmar os diffs, pendências e a conclusão do CI desse SHA. Não usar a aprovação de um SHA anterior.
2. Executar manualmente o workflow **Phase 10 candidate evidence** com o SHA completo e o ID do CI push bem-sucedido. Ele verifica a origem/resultado do CI via GitHub, constrói e sela dist + migrações, confere main novamente e guarda evidência temporária. Não faz deploy, não usa token Netlify, não inicia modelos ou Runner.
3. Preservar selo independente, build, CI e identificadores; coletar evidência do pacote Functions real separadamente. O gate v2 exige a medição de Functions vinculada ao SHA, site e deploy candidato. O selo de assets não representa o backend.

## Gate obrigatório

O caderno de evidência JSON v2 contém release (stamp v1), expectedSeal (digest independente), ci {commitSha,runId,conclusion,evidenceSha256}, chapters (20 entradas únicas numeradas 1–20) e checks (13 entradas com chaves definidas em scripts/phase10-gate.mjs). Cada entrada inclui commitSha, status, environment, evidenceRef, evidenceSha256, responsible, startedAt, endedAt e metrics quando exigidas. PASS requer prova independente; não use evidência simulada como hospedada. SHA e timestamps precisam corresponder ao mesmo candidato. As janelas de 24h e 72h devem ser reais, não comprimidas. Registrar resultados FAIL/BLOCKED/NOT_RUN sem fabricar evidências; o gate recusa todos. Nenhuma exceção automática aos requisitos obrigatórios.

Executar: node scripts/review-phase10.mjs SHA_ATUAL_MAIN EVIDENCIA.json. O resultado READY_FOR_MANUAL_OWNER_REVIEW é revisão estrutural local, não uma autorização de publicação. O operador verifica pessoalmente as origens e hashes dos comprovantes, incluindo teste de segurança, custos, acessibilidade, restauração isolada, rollback, testes com app fechado, Safari físico e métricas. A matriz por capítulo deve cobrir requisitos e critérios específicos do Blueprint, não apenas links genéricos.

Após autorização explícita, opcionalmente revisar seu registro com node scripts/review-phase10.mjs SHA_ATUAL_MAIN EVIDENCIA.json SITE_ID APROVACAO.json. O registro contém candidate, seal, evidenceDigest, siteId, expiresAt, decision=APPROVE_PUBLICATION e revoked=false. Ele vincula os dados ao candidato e detecta mudanças, mas não autentica o proprietário: verificação independente da aprovação e do estado vigente é obrigatória. READY_FOR_MANUAL_PUBLICATION_RECHECK ainda não autoriza uma operação automática.

## Publicação

Manter bloqueio de autopublicação. Não iniciar build pago sem autorização. Revalidar main, CI, gates, orçamento e aprovação imediatamente antes de uma única publicação controlada. Conferir ID, SHA, assets e Functions do deploy, smoke real (login, chat, retomada, arquivo e controles) e conciliar ledger. Se falha crítica, manter despacho desligado, usar o procedimento de rollback existente e registrar evidências; não reverter dados automaticamente. Se main mudar durante a revisão, reabrir o gate para o novo candidato.

## Estado inicial

Implementação do gate e testes de contrato: pendentes de CI deste commit. Homologação hospedada, janela 72h, restore, aprovação e publicação: NOT_RUN. Nenhum gasto ou deploy nesta entrega. Ver docs/roteiro-validacao-00-10.md e docs/rollback.md.

## Prova de recuperação isolada

A CI gera o selo de assets e migrações para o SHA em teste. O pacote de Functions e as provas hospedadas continuam independentes. O ensaio quarantine-restore-drill usa PostgreSQL descartável, bytes sintéticos e um diário simulado. Não usar esse resultado como PASS hospedado.

Para restore, registrar em metrics os booleanos postgresVerified, blobsVerified, journalVerified e revocationsVerified com valor true, dispatchEnabled com valor false e pendingReviewCount e duplicateEffects iguais a zero. Validar o recibo de quarantine.verified contra o plano e comparar o inventário, os bytes e o diário. Se houver pendências financeiras, reconciliar com prova independente e repetir o ensaio. Preservar a quarentena em caso de divergência após COMMIT. Uma cópia verificada não autoriza ativar o despacho.

## Requisitos adicionais do caderno v2 (lote 5)

- `candidateEnvironment`: siteId, deployId, databaseId (identificador não secreto), configSha256 (configuração não secreta), migrationsSha256.
- `functions`: commitSha, siteId, deployId, expectedSha256 (artefato independente), observedSha256 (pacote observado), artifactRef, evidenceRef e evidenceSha256. Todos são obrigatórios. O comando review-release também exige diretório Functions e digest independente; não basta o bundle de assets.
- Cada evidência PRIVATE_HOSTED/PHYSICAL_DEVICE inclui `execution` com os cinco campos de candidateEnvironment e executionId. Restore identifica ainda restoreTargetSiteId e restoreTargetDatabaseId distintos dos originais; security_and_cost exige PRIVATE_HOSTED.
- `performancePolicy`: minSamples (piso técnico de 20 amostras), admissionP95MaxMs, firstTextP95MaxMs, queueP95MaxMs, completionP95MaxMs e availabilityMinBps (pontos-base). O proprietário deve aprovar as metas antes da coleta. Em operation_72h, informar samples, admissionP95Ms, firstTextP95Ms, queueP95Ms, completionP95Ms e availabilityBps; o gate recusa ausência ou resultado fora das metas. Nenhum valor sintético conta como homologação.
- Cadernos v1 não podem aprovar a revisão v2. O selo público de assets/migrações continua v1, para não confundir um novo formulário de evidência com uma alteração no deploy existente.
- A revisão continua estrutural: o hash declarado não autentica arquivos, pessoa, ambiente ou medição. Verificar fontes independentemente. Não há publicação ou ativação automática.
