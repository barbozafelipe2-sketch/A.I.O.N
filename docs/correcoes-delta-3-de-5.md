# AION · Correções após a auditoria 3/5

Este adendo substitui os trechos anteriores sobre o corpo de jobs, a recuperação apenas por create.json e o inventário de onze tabelas. Código pendente de homologação.

## Artefatos

POST /api/v1/artifacts/jobs exige sessão recente e CSRF. O corpo antigo direto deixa de ser aceito. Para imagem e Drive, enviar {"action":"quote","job":...} com o job existente, operation UUID minúsculo, ceiling inicial 0 e deadline em ms. Mostrar a operação, conteúdo, destino e teto retornados ao usuário. Só após aceite explícito, devolver os campos job, signature e expires da resposta com action confirm e approve true. A assinatura dura no máximo dois minutos. Uma nova operação representa novo efeito. Não gerar outro UUID para resolver resposta perdida. Usar {"action":"recover","operation":"UUID"} com o mesmo proprietário. Imagem retorna bytes e Drive retorna recibo. Sem resultado persistido ou com cobrança incerta, preservar a reserva para conciliação.

Habilitar imagem somente com preço fixo homologado por geração e AION_FIXED_IMAGE_MICROUSD inteiro positivo. O valor liquidado é estimado. Não usar para tarifação variável. Drive exige AION_DRIVE_ZERO_COST=1 após confirmação do custo marginal zero. Reserva técnica de um microdólar, liquidada por zero. As flags anteriores continuam necessárias. Não há ativação neste commit.

## Recuperação

Novo formato de captura exige novo snapshot. Além das tabelas anteriores, inclui tarefas, planos, etapas, eventos, checkpoints, reservas, buckets, rotinas, versões, ocorrências, uploads, partes, aprovações e relações. A cópia tipada recovered não possui gatilhos, constraints, execução automática ou acesso público. O material bruto em quarantine é sensível. Não promover diretamente. O script desativa rotinas, revoga autorizações ativas e bloqueia trabalho não terminal na projeção. Inspecionar quarantine.pending_review e reconciliar com o diário e recibos externos. Somente quarantine.verified após nova leitura indica conferência pós-commit. Se ausente, isolar o destino e investigar. O limite de 16 MiB e a pausa de escritores permanecem.

Runner de operador usa recover PLAN.json [TASK_ID] para buscar tarefa existente se create.json estiver ausente ou ilegível. Exige prompt integral correspondente e identidade do projeto pela CLI. Se o formato não expuser esses campos, conferir manualmente. Não repetir start.

## Aceite a executar

1. Cotar e adulterar sessão, teto, destino, arquivo ou prazo. Confirmar recusa sem efeito.
2. Esgotar orçamento e confirmar ausência de chamada. Confirmar simultaneamente duas vezes e verificar uma reserva e um despacho.
3. Interromper após persistência do resultado e após recibo. Recuperar com o mesmo UUID. Conferir custo único e isolamento entre usuários.
4. Simular perda de create.json, resposta ambígua, prompt ausente e ID divergente. Conferir zero criações extras.
5. Restaurar captura recente com tarefas vinculadas e cobranças incertas. Conferir relações, bloqueios e inventário. Simular corrupção após commit e exigir ausência da marca verified.
6. Validar rollback, congelamento de escritores, recusa de autorização revogada e nenhuma execução por reabertura.
