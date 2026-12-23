# Auditoria A.I.O.N. — revisão de 22/12/2026

## Escopo e método

Base auditada: `3fe1a92ff74e4a7f1efa25a011d40de7e7fd58d3`, main de
[barbozafelipe2-sketch/A.I.O.N](https://github.com/barbozafelipe2-sketch/A.I.O.N).
A comparação com o baseline `f5b24ea` identifica 20 commits e 123 caminhos
alterados, sem atraso relativo à base. A revisão abaixo é uma auditoria
dirigida dos 13 itens de reparo, com leitura dos contratos, entradas,
adaptadores, consumidores e fixtures relevantes na revisão exata. Não é
uma afirmação de leitura linha por linha de todos os arquivos do repo.
Não se usou um checkout antigo como prova de comportamento atual.

Fonte de requisitos: [Blueprint A.I.O.N. Core 1.0, edição de 17/12/2026](https://docs.google.com/document/d/10cX74komZwznyKc2EQlDMCnwbUymMzvAv-N8TSDjpfY/edit)
e decisões posteriores do proprietário: modelo selecionado manualmente,
GitHub direto na main sem Agent Runner (worker de chat mantido), OAuth
após publicação, nenhuma implantação intermediária. O Blueprint exige
distinção entre implementação e homologação e condiciona embeddings
a aprovação; não é uma exigência de banco vetorial externo.

Foram consultadas, pelo manifesto e pelos blobs da revisão Olympus
`476233bafba23c575e2043508d53ce64a9d2eaf0`, Auditoria de Entregável,
Revisor Implacável e Security Audit (este último documentado, não
certificado). Revisão defect-first, contratos e prova verificável.
Participaram revisores técnicos em frentes separadas; alguns também
participaram de entregas anteriores, portanto não se reivindica
certificação independente integral. Correções agrupadas somente após
identificação dos achados; sem novas dependências, sem trocar o mecanismo
de filas, sem refatoração de aparência e sem chamada real de fornecedor.

## Matriz dos 13 pontos

| # | Requisito | Veredito de código e evidência | Ação / limitação |
|---|---|---|---|
| 1 | Cérebro manual e execução de código | PARCIAL. `src/server/chat/http.ts:57-58` podia deixar o modo manual cair para a rota legada se a lista de modelos configurados estivesse vazia; `src/server/chat/admission.ts:186-189` exige pin quando a política é instalada. | Centralizar a política de seleção em `manualChatSelectionRequired` e manter a lista vazia como indisponibilidade. GitHub direto não requer Agent Runner; execução arbitrária/workers externos e teste ao vivo são diferentes. |
| 2 | Workspace | IMPLEMENTADO como código, OAuth pendente. `src/server/integrations/workspace/hosted-write.ts:35-43` usa defaults de produção, não exige preencher as quatro flags ausentes. `netlify/functions/workspace.ts:23-63` não rechecava owner explicitamente, aceitava JSON com limite informado mas sem limitar bytes reais. | Verificar proprietário ativo, Origin e CSRF; leitor JSON com limite real. Preservar callback, opt-outs e grants separados. Muse relatou 6 APIs ativas; confirmar URI sem caractere extra e consentimento depois de publicar. |
| 3 | GitHub App | IMPLEMENTADO para leitura tipada e commit direto delimitado: `github-main-chat.ts`, `linked-main-permission.ts` e `direct-main-commit.ts` verificam grant/permissões, aprovação, SHA base e recibo. | Modelo manual prepara; app aplica. Sem Runner. Arquivos existentes completos e regulares, máximo quatro por proposta; a amostra/trecho não certifica edição integral. Vincular conta após publicação. |
| 4 | Navegador de fundo | PARCIAL. `src/server/integrations/public-page/browserbase.ts:86-89` podia receber about:blank antes de a navegação terminar. A configuração extra de política é opcional. | Esperar transitoriamente a página inicial dentro do prazo existente, confirmar política se explicitamente pedida, manter release e escopo. Chave/ID/uso Free configurados; somente leitura pública, sem formulários ou login, sem sessão real comprovada. |
| 5 | Imagem Sunburst | Defeito na base: `src/server/media/gateway-image.ts:150-166` exigia upload de uma parte. | Reconstituir manifesto multipart imutável dentro de 4 MiB, verificar partes, bytes, SHA integral e versão atual. API de geração/edição e contabilidade estimada preservadas; nenhuma chamada paga. |
| 6 | Arquivos / documentos / projetos | Parcial na base: `src/server/chat/http.ts:60,211-212` e `src/features/chat/PersistentChat.tsx:554,709,988` excluíam upload/anexo de projeto; `src/server/artifacts/library.ts:148` pedia 8k mesmo para texto menor. | Vincular ciclo de upload ao projeto ativo do owner e manter isolamento na admissão, worker, listagem, prévia e download. Separar reader CHAT_TEXT de prévia de biblioteca. OCR/interpretação visual ou documento primário de projeto continuam capacidades distintas. |
| 7 | Push / briefing | Defeito de oportunidade em `src/server/notifications/web-push.ts:118-133` com uma tentativa e apenas 1h de candidatos, enquanto manutenção rotativa ocorre a cada 15min. | Drenar até três pares elegíveis dentro do prazo existente, horizonte 24h, consentimento e dedupe intactos. Aceite HTTP nunca significa visualização no aparelho. |
| 8 | Flash alternativa | Condicional. `src/server/queue/manual-chat-model-config.ts:50-68` e `src/server/models/netlify-gateway.ts` preservam modelo e rota fixados antes do despacho. | Sem nova tentativa incerta, sem substituição por outro modelo; slug OpenRouter não confirmado no catálogo Netlify, portanto não ativar. |
| 9 | Memória | Implementada para janelas persistentes de 2.500 mensagens, recuperação textual/associativa e proveniência em `src/server/memory/{consolidation,personal-memory,project-recall,recall-terms}.ts`. | Embeddings densos permanecem condicionados à disponibilidade, aprovação e evidência (§3, §12.10 e §20.8 do Blueprint). Não abrir serviço/banco separado. |
| 10 | Missões / VIGIA | Defeito na base: `src/server/queue/hosted-queue.ts:220-222` podia avançar um pai e retornar EMPTY antes de a etapa recém-criada entrar na lista de candidatos. | Reavaliar uma única vez após avanço local sem wake e sem falha; nunca repetir wake ambíguo, publicado ou adiado. Agendamento rotativo permanece, não promessa de horário exato. |
| 11 | Skills | PARCIAL. `skills/manifest.json`, `src/server/skills/catalog-coverage.ts`, `netlify/functions/native-contracts.ts:39-63`: catálogo de 78, 13 nativas, 20 fluxos condicionais, 45 referências. | Revisão, aprovação versionada e escopo preservados. Não declarar 78 ferramentas executáveis. Usar skills como método nesta auditoria não instala serviços nem concede novas permissões ao AION. |
| 12 | ElevenLabs | Defeito de corrida na base: `netlify/functions/chat-narration.ts:64-78` revalidava a mensagem, não a sessão ao final da síntese. | Reautenticar sessão/owner antes de devolver o áudio privado, preservar cache e dedupe. Voz e chave configuradas; iPhone e transmissão real ainda não comprovados. |
| 13 | Backup e recuperação | PARCIAL. `src/server/operations/hosted-private-backup.ts:152-196` e `scripts/private-recovery.mjs` contêm captura criptografada, HMAC, readback e restauração isolada. | Destino de arquivo, chave independente e ensaio hospedado ainda pendentes. Limites de captura permanecem documentados; não substituir dados de produção. |

## Qualidade de código e validação

- Políticas com nomes explícitos e independentes de disponibilidade; leitores
  de anexos e fontes por escopo; composição do executor legível por
  responsabilidade; montagem multipart separada do transporte de imagem;
  drenagem e follow-up com limites e regras de não repetição testáveis.
- Contratos estritos, owner/Origin/CSRF, projeto ativo, SHA e versão,
  manifesto imutável e recibos permanecem; nenhuma alteração de segredo,
  implantação ou orçamento do provedor.
- CI anterior: revisão `3fe1a92`, [run 51239796035](https://github.com/barbozafelipe2-sketch/A.I.O.N/actions/runs/51239796035), concluído com sucesso.
  A revisão de correção tem seus próprios testes de regressão e exige CI
  correspondente à nova main. Não extrapolar o CI anterior.
- Verificação local parcial: análise de sintaxe via transformação TypeScript no Node 24.24.0
  e `node --check`, nos 25 arquivos TS do lote (25/25 aprovados).
  Não equivale à tipagem completa, execução do Vitest ou validação
  local dos três arquivos TSX; essas verificações dependem do CI. Dependências não instaladas nesta sessão. CI executará
  lint, typecheck, unit/contract, build e integrações descartáveis.
- Veredito: **APROVADO COM RESSALVAS para revisão de código**, não para
  funcionamento integral em produção. Ainda são necessárias confirmação do
  CI do commit corretivo, OAuth/consentimento do Google e GitHub após
  publicação, verificação dos serviços no app publicado e
  backup/restauração. A publicação permanece do proprietário.
