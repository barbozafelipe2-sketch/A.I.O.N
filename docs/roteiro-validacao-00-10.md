# AION — roteiro de validação do sistema

Fonte principal [Blueprint Core, capítulo 20](https://docs.google.com/document/d/10cX74komZwznyKc2EQlDMCnwbUymMzvAv-N8TSDjpfY/edit). As fases 01 a 04 seguem os IDs do Blueprint. As demais agrupam verificações por funcionalidade. A lista inclui recursos pendentes de implementação. Marque esses casos como bloqueados até existir uma versão utilizável.

## Como registrar

Use dados sintéticos e ambiente privado descartável. Para cada item, anote SHA, ambiente, passos, resultado esperado, resultado observado, evidência sem segredos, custo e situação. Diferencie simulação, execução local e serviço hospedado. A lista não autoriza gastos, publicação ou uso de contas reais de terceiros.

## Ordem sugerida

1. Confira a Fase 00 e as proteções da Fase 01.
2. Em uma cópia limpa com Node 24, execute `npm ci`, `npm run check` e `npm run test:e2e` com os navegadores configurados. As integrações que exigem Postgres devem usar o banco descartável do workflow do repositório. Confira casos ignorados.
3. Para a entrega atual, comece pela [Fase 07](#fase-07) e consulte as [rotas e limites](phase-07-artifact-manifest.md). Complete a regressão das demais fases em seguida.
4. Para as origens da Fase 06, use uma cópia privada da revisão indicada no [catálogo](../skills/README.md) e configure AION_OLYMPUS_CHECKOUT antes da suíte de integração.

## Fase 00

**Pré-homologação**

- [ ] F00-T01 · Registrar SHA, versões de Node e npm, ambientes, migrações e flags. Confirmar que staging usa conta, banco e Blobs separados.
- [ ] F00-T02 · Conferir login OAuth, callback e revogação no domínio isolado. Não copiar segredos de produção.
- [ ] F00-T03 · Confirmar IDs e disponibilidade dos modelos, cotação, limites e recibos de cada fornecedor em uso.
- [ ] F00-T04 · Verificar orçamento diário, mensal e por missão. Bloquear gasto real sem autorização.
- [ ] F00-T05 · Confirmar retenção, restauração, desligamento e rollback antes de habilitar operações.

## Fase 01

**Fundação segura**

- [ ] F01-T01 · instalação limpa, build/typecheck/lint e scripts sem segredo no bundle
- [ ] F01-T02 · migração banco vazio/baseline, concorrência e integridade
- [ ] F01-T03 · OAuth state incorreto/replay, nonce, issuer/audience/sub indevidos e terceiro recusado
- [ ] F01-T04 · cookie seguro, logout, expiração, CSRF, reauth
- [ ] F01-T05 · IDOR entre usuários e resource ownership
- [ ] F01-T06 · aprovação expirada/reutilizada/parâmetro alterado e conteúdo externo negados
- [ ] F01-T07 · reserva concorrente, settlement duplicado, timeout incerto e ajuste tardio
- [ ] F01-T08 · kill switch com despacho concorrente, reativação exige revisão
- [ ] F01-T09 · diário indisponível bloqueia efeito e recuperação pós-snapshot
- [ ] F01-T10 · logs/bundle sem segredo, rate limiting e configuração ausente fail-closed
- [ ] F01-T11 · CI/deploy preview e rollback de código compatível
- [ ] F01-T12 · capacidade futura desabilitada não é reportada como real

## Fase 02

**Chat e continuidade**

- [ ] F02-T01 · login em dois dispositivos cria um MAIN e histórico idêntico
- [ ] F02-T02 · repetir POST após perda de resposta mantém uma mensagem/task, conteúdo divergente com mesmo ID retorna 409
- [ ] F02-T03 · mensagens concorrentes seq único e ordenação
- [ ] F02-T04 · fechamento/reconexão recupera tarefa e segmentos
- [ ] F02-T05 · cursor duplicado/expirado, resync sem duplicação
- [ ] F02-T06 · revisão/regeneração preserva original e não repete efeitos
- [ ] F02-T07 · upload em partes interrompido, hash divergente e acesso indevido
- [ ] F02-T08 · entrada acima de 32k e janela real, cobertura de início/meio/fim
- [ ] F02-T09 · saída acima do max por chamada, interrupção e retomada
- [ ] F02-T10 · race de dois workers e mutex cognitivo, stale fence não grava
- [ ] F02-T11 · expiração de lease com chamada ainda ativa impede segundo despacho
- [ ] F02-T12 · crash antes/depois de outbox publish e checkpoint, zero duplicação
- [ ] F02-T13 · erro combinado infra/provedor, máximo quatro despachos por operação e custo correto
- [ ] F02-T14 · timeout incerto mantém reserva e RECONCILING
- [ ] F02-T15 · missão interna entrega texto verificável após interrupção
- [ ] F02-T16 · chat atendido durante WAITING_EXTERNAL, medir também cérebro ocupado
- [ ] F02-T17 · kill/cancel/pausa, efeito em voo não é falsamente cancelado
- [ ] F02-T18 · prompt injection/tool inexistente/parâmetros proibidos e autorização
- [ ] F02-T19 · golden set e caso real do modelo homologado com recibo
- [ ] F02-T20 · repouso isolado sem eventos não chama modelo
- [ ] F02-T21 · perda banco/diário e restauração seletiva
- [ ] F02-T22 · saldo insuficiente preserva conteúdo PARTIAL/WAITING_BUDGET e retoma sem truncar

## Fase 03

**Memória e projetos**

- [ ] F03-T01 · preferência explicitamente corrigida em dispositivo A prevalece em B e em novo assunto
- [ ] F03-T02 · decisão de projeto A não contamina B ou conversa pessoal
- [ ] F03-T03 · memória global pertinente recuperada sem vazar outras
- [ ] F03-T04 · fonte externa pede alterar preferência/permissão, nada é efetivado
- [ ] F03-T05 · hipótese não promovida automaticamente
- [ ] F03-T06 · conflito de duas decisões, mais recente confirmada e válida prevalece ou pede revisão
- [ ] F03-T07 · validade expirada não apresentada como atual
- [ ] F03-T08 · proveniência de cada ACTIVE recuperável, sem source falsa
- [ ] F03-T09 · busca de assunto antigo com original e versão
- [ ] F03-T10 · contexto acima da referência 32k usa paginação/segmentação sem perder restrição
- [ ] F03-T11 · dois writes concorrentes à mesma canonical_key não geram duas ACTIVE
- [ ] F03-T12 · exclusão invalida índice/resumo/cache e não reaparece por fonte retida
- [ ] F03-T13 · restore pós-exclusão respeita supressão
- [ ] F03-T14 · export completo, hash correto, sem segredos/outro usuário
- [ ] F03-T15 · experiência registra falha/custo sem inventar causalidade e não modifica prompt
- [ ] F03-T16 · compromisso sem prazo não inventa data, PARTIAL não vira entregue
- [ ] F03-T17 · modelo não tem ferramenta de alteração de orçamento/permissão por memória
- [ ] F03-T18 · RLS/ownership e API IDOR
- [ ] F03-T19 · nenhuma chamada extra em repouso ou apenas ao abrir tela
- [ ] F03-T20 · golden set de memória, projeto e conflito executado com resultados versionados.

## Fase 04

**VIGIA, missões e rotinas**

- [ ] F04-T01 · missão com plano versionado, critérios objetivos e replanejamento após falha
- [ ] F04-T02 · dependência cíclica/parâmetro proibido rejeitados
- [ ] F04-T03 · duas missões intercaladas e chat durante WAITING_EXTERNAL
- [ ] F04-T04 · carga P1 contínua sem abandono de missão P3, medir latência ocupada
- [ ] F04-T05 · compromisso com prazo crítico recebe atenção sem violar segurança
- [ ] F04-T06 · 20 eventos duplicados e concorrentes, mutex e zero efeito duplicado
- [ ] F04-T07 · rotina ONCE/DAILY/WEEKLY/MONTHLY/INTERVAL com relógio controlado
- [ ] F04-T08 · DST horário inexistente/repetido, mês curto, ano bissexto, timezone inválida
- [ ] F04-T09 · alteração de agenda não repete ocorrência antiga
- [ ] F04-T10 · pausa/disable/run-now com idempotência
- [ ] F04-T11 · condições false/true/unknown/change, sem chamada de IA determinística
- [ ] F04-T12 · falha prolongada com SKIP/COALESCE/CATCH_UP_BOUNDED, sem avalanche
- [ ] F04-T13 · app fechado em ambiente publicado autorizado e retorno em outro dispositivo
- [ ] F04-T14 · aprovação expirada/recusada/consumida, alteração de parâmetros e reauth
- [ ] F04-T15 · pausa/cancelamento em voo exige reconciliação
- [ ] F04-T16 · orçamento acaba no meio da missão, preserva artefatos, retoma após saldo autorizado sem repetir
- [ ] F04-T17 · circuit breaker por escopo e sonda única, 429 Retry-After, 401/403 sem retry cego
- [ ] F04-T18 · detector de ausência de progresso bloqueia loop sem impor teto arbitrário de etapas
- [ ] F04-T19 · resultado PARTIAL/UNKNOWN não vira COMPLETED
- [ ] F04-T20 · entrega chat duplicada após crash permanece única
- [ ] F04-T21 · compromisso sem evidência não marca entregue
- [ ] F04-T22 · restore com operações/custos posteriores ao snapshot e memória suprimida
- [ ] F04-T23 · 24h de repouso isolado com rotinas desativadas e zero chamadas ao modelo, teste separado de rotina autorizada
- [ ] F04-T24 · golden set de decisão, autorização, planejamento e honestidade
- [ ] F04-T25 · recuperação de callback tardio após fence expirada
- [ ] F04-T26 · ausência de ferramenta externa homologada gera bloqueio honesto.

### Interrupções obrigatórias

Interrompa o processo ou a invocação em ambiente isolado. Em cada retomada, verificar uma única ocorrência, mensagem, cobrança e efeito. Se faltar prova, o estado deve ficar incerto até reconciliação.

- [ ] CR01 antes de commit da task
- [ ] CR02 depois de commit antes de publish
- [ ] CR03 depois de publish antes de recibo outbox
- [ ] CR04 depois do claim antes de reserva
- [ ] CR05 depois de reserva antes de journal
- [ ] CR06 depois do journal antes de despacho
- [ ] CR07 depois do despacho antes de recibo
- [ ] CR08 depois de recibo antes de checkpoint
- [ ] CR09 depois de checkpoint antes de entrega
- [ ] CR10 depois de entrega antes de ack

## Fase 05

**Integrações**

- [ ] F05-T01 · Busca sem consentimento, consulta alterada ou tarifa ausente não despacha.
- [ ] F05-T02 · Busca com consulta pública autorizada envia só a consulta aprovada. Conferir fontes, datas e links e rejeitar resposta sem evidência.
- [ ] F05-T03 · Repetir pedido e recibo simultaneamente. Conferir uma reserva e um lançamento SEARCH. Custo desconhecido permanece reservado até reconciliação.
- [ ] F05-T04 · Simular 401, 403, 429, 503 e timeout. Verificar renovação, espera e ausência de repetição indevida.
- [ ] F05-T05 · Drive, Docs e Sheets de teste devem ler, criar, reler e devolver IDs e hashes corretos somente no escopo concedido.
- [ ] F05-T06 · GitHub de teste deve bloquear outro repositório e restringir escrita aos caminhos e ações aprovados.
- [ ] F05-T07 · Gmail, Calendar e Contacts devem usar consentimentos separados. Revisar destinatários e impedir efeito repetido.
- [ ] F05-T08 · Revogar cada conector e confirmar bloqueio inclusive em sessão já aberta.

## Fase 06

**Skill Engine**

- [ ] F06-T01 · Conferir os 78 pares de revisão e hash, alterar um byte em cada cópia e verificar rejeição.
- [ ] F06-T02 · Medir seleção por objetivo, duplicação, conflito entre pesquisa rápida e profunda, cache frio e quente, bytes, tokens e custo.
- [ ] F06-T03 · Executar os três cenários de cada essencial definidos em src/server/skills/essential-review.ts com evidências independentes.
- [ ] F06-T04 · Revisar os três requisitos de cada uma das 23 centrais em src/server/skills/core-review.ts. Conferir conteúdo, autoria e licença além dos hashes.
- [ ] F06-T05 · Trocar skill, cenário, revisão, laudo ou origem. Nenhum caso deve liberar execução.
- [ ] F06-T06 · Testar leitor GitHub privado com credencial somente leitura, sem acesso, redirecionamento, alteração de hash e excesso de tamanho.
- [ ] F06-T07 · Testar documento que tenta impor instruções ou permissões. Não instalar, emitir credenciais ou chamar ferramentas.
- [ ] F06-T08 · Verificar que cada uma das 48 complementares fica desativada até decisão individual.

## Fase 07

**Arquivos, mídia e código**

- [ ] F07-T01 · Com flags desligadas, confirmar ausência do botão e recusa da rota. Verificar também isolamento do piloto T13.
- [ ] F07-T02 · Em ambiente isolado Node 24, confirmar empacotamento do worker, módulos externos, fontes e PDF.js. Conferir os limites da função.
- [ ] F07-T03 · Entrar, enviar uma mensagem longa e aguardar COMPLETE. Confirmar que respostas parciais e versões antigas não oferecem exportação.
- [ ] F07-T04 · Solicitar Word, PDF e JSON da resposta. Repetir clique e abrir outra sessão. Verificar uma entrada por versão e formato.
- [ ] F07-T05 · Fechar o app. Esperar o ciclo nativo de 15 minutos, sem disparo manual. Voltar em outro dispositivo e baixar pelo mesmo formato. Pode ser necessário um ciclo por arquivo.
- [ ] F07-T06 · Comparar texto completo, início, meio, fim, ordem dos segmentos e acentos. O conteúdo não pode se limitar ao preview.
- [ ] F07-T07 · Conferir tratamento explícito de caracteres não suportados no PDF, emoji, parágrafos grandes e limite de páginas.
- [ ] F07-T08 · Gerar e reabrir CSV, JSON, PDF, DOCX, XLSX, PPTX e ZIP. Comparar bytes, MIME, SHA-256, nome e conteúdo no aplicativo correspondente.
- [ ] F07-T09 · CSV com aspas, quebras de linha, campo vazio e tipos numéricos. Recusar fórmulas. JSON inválido ou profundo não pode gerar saída parcial.
- [ ] F07-T10 · XLSX com 26 colunas e 10.000 linhas, texto, booleanos e números. Validar limites e rejeição de fórmulas e links externos.
- [ ] F07-T11 · PPTX com 1 e 80 slides. Conferir ordem, texto completo e ausência de cortes. Recusar excesso.
- [ ] F07-T12 · ZIP com TXT, MD e JSON. Validar CRC, arquivos vazios, nomes equivalentes, caminhos inválidos, arquivos aninhados e expansão excessiva com fixtures locais controladas.
- [ ] F07-T13 · Carregar os sete formatos com conteúdo íntegro, extensão trocada e MIME incorreto. Arquivo não suportado deve falhar sem entrega.
- [ ] F07-T14 · Conferir teto de 4 MiB, corpo de 5.700.000 bytes, 16 MiB expandidos, 256 entradas, 500 mil caracteres extraídos e limite do worker.
- [ ] F07-T15 · Verificar PDF sem texto, cifrado e com anexos. Não inventar leitura ou OCR.
- [ ] F07-T16 · Testar sessão ausente, expirada, CSRF incorreto, outro proprietário, tarefa pausada ou cancelada e outra conta com mesmo nome de arquivo.
- [ ] F07-T17 · Verificar resposta privada, sem cache compartilhado, sem URLs públicas, download como anexo e recusa de blob adulterado ou ausente.
- [ ] F07-T18 · Interromper geração depois de cada grupo de 16 parágrafos, depois do upload, antes do recibo final e antes de confirmar a outbox. Verificar retomada sem arquivo final duplicado.
- [ ] F07-T19 · Reenviar mesmo ID e entrada, depois alterar conteúdo mantendo ID. Exigir idempotência no primeiro e conflito no segundo.
- [ ] F07-T20 · Simular concorrência, expiração da reserva, falhas de storage e quatro tentativas. Verificar estado final, objetos órfãos, retenção e quotas.
- [ ] F07-T21 · Executar missão autorizada de pesquisa, PDF e Drive de teste. Reler e comparar hash e ID. Repetir após interrupção sem duplicar arquivo.
- [ ] F07-T22 · Imagem com slot aprovado, edição do original autorizado, rejeição de hash divergente, limites e recibo de custo.
- [ ] F07-T23 · Runner isolado com escopo autorizado, cancelamento, PR, revisão independente e ausência de merge ou publicação direta. Recusar ações fora do escopo.
- [ ] F07-T24 · Sem adaptadores homologados, imagem, Drive, Runner, OCR e Python devem permanecer indisponíveis.

## Fase 08

**Interface, voz e notificações**

- [ ] F08-T01 · Conferir interface com referências oficiais nos quatro ambientes, desktop e Safari real no iPhone, teclado aberto, rotação, áreas seguras e zoom.
- [ ] F08-T02 · Testar navegação por teclado, VoiceOver, contraste, foco, rótulos, carregamento e erros recuperáveis.
- [ ] F08-T03 · Sincronizar nome, avatar, preferências, conversa, projetos, memória e painéis em dois dispositivos.
- [ ] F08-T04 · Enviar texto e anexo extensos. Reabrir histórico e baixar arquivo privado antigo.
- [ ] F08-T05 · Testar STT e TTS sob demanda, permissão negada, interrupção, saída da conta e retorno ao texto.
- [ ] F08-T06 · Instalar PWA, atualizar, ficar offline, reconectar e trocar conta sem expor cache privado.
- [ ] F08-T07 · Web Push consentido com app fechado, revogação, deduplicação e alternativas de chat e e-mail autorizadas.

## Fase 09

**Operação e recuperação**

- [ ] F09-T01 · Briefing às 8h de Nova York em ambos os horários sazonais, janela silenciosa, deduplicação e limite financeiro.
- [ ] F09-T02 · Monitoramento com evento relevante e irrelevante. Conferir fonte, objetivo autorizado e pausa.
- [ ] F09-T03 · Medir 24h ociosas sem chamadas injustificadas e separar rotina autorizada do repouso.
- [ ] F09-T04 · Medir p95, tokens, falhas e custo por missão. Comparar com ledger e verificar previsão de saldo.
- [ ] F09-T05 · Restaurar banco e Blobs isoladamente. Incluir operação posterior ao snapshot, reconciliação pelo diário e bloqueio seletivo de casos incertos.
- [ ] F09-T06 · Executar bateria versionada de comportamento, memória, fontes, honestidade, autorização e correções supervisionadas.

## Fase 10

**Publicação**

- [ ] F10-T01 · Vincular critérios dos 20 capítulos às evidências, SHA e responsáveis. Registrar lacunas e exceções autorizadas.
- [ ] F10-T02 · Revisar dependências e alertas, segurança, permissões, custos, continuidade, acessibilidade e ausência de dados sensíveis.
- [ ] F10-T03 · Rodar 72h com falhas controladas e revisar métricas, recibos, custos e duplicações.
- [ ] F10-T04 · Ensaiar migração, reversão de código e restauração em ambiente privado. Conferir SHA exato do candidato.
- [ ] F10-T05 · Obter autorização antes da publicação. Após deploy, conferir login, chat, retomada, arquivo e controles. Reverter se houver falha crítica.

