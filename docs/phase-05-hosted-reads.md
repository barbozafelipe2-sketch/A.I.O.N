# F05 — leituras autenticadas (frente 3/7)

Implementação de código; não representa homologação nem ativação. O endpoint POST /api/v1/integrations/read exige sessão privada, reautenticação recente, CSRF e Origin canônico. Limite de 20 pedidos por minuto por conta; recibos de auditoria sem conteúdo ou tokens. Cada resposta é marcada como dado externo não confiável. Não existe dispatch de escrita nesta rota.

- Google: reaproveita OAuth com PKCE, nonce, identidade Google vinculada à sessão, refresh token criptografado e revogação. Escopos separados por serviço. Gmail (busca/lista + metadados), Calendar (lista primary em intervalo de até 366 dias), Contacts (lista/detalhe), Drive (lista dos arquivos autorizados ao app), Docs (texto limitado explicitamente) e Sheets (valores de faixa). Drive/Docs/Sheets preservam drive.file. Conexões novas aparecem na interface Workspace, sem criar pastas para Gmail/Calendar/Contacts.
- GitHub App: JWT assinado no servidor, token temporário por chamada, allowlist por ID e nome completo do repositório, permissões somente leitura por operação. Lista repos, issues, PR, commits e checks. Não aceita URL livre, token do cliente ou escrita.
- Limites: respostas de fornecedor até 2 MB, timeout de rede, sem redirect. Sem segredo no navegador. O operador precisa configurar OAuth e completar consentimento individual no Google; o cliente web de login pode ser compartilhado, conforme [configuração do Workspace](f05-workspace.md). GitHub depende das permissões da instalação.

## Configuração (desligado por padrão)

AION_INTEGRATION_READS_ENABLED=0
AION_GITHUB_READ_ENABLED=0
AION_GITHUB_APP_ID
AION_GITHUB_INSTALLATION_ID
AION_GITHUB_PRIVATE_KEY
AION_GITHUB_ALLOWED_REPOS (JSON array de objetos {name:"owner/repo",id:123}, até 50)
AION_GMAIL_ENABLED=false / AION_GMAIL_CLIENT_ID / AION_GMAIL_CLIENT_SECRET (opcionais)
AION_CALENDAR_ENABLED=false / AION_CALENDAR_CLIENT_ID / AION_CALENDAR_CLIENT_SECRET (opcionais)
AION_CONTACTS_ENABLED=false / AION_CONTACTS_CLIENT_ID / AION_CONTACTS_CLIENT_SECRET (opcionais)
OAUTH_ACTIVE_VERSION e OAUTH_ENCRYPTION_KEYS (configuração existente).
As flags por serviço são opt-out em produção. Credenciais dedicadas passam à frente do cliente de login apenas quando fornecidas em par completo. Cada serviço exige consentimento próprio, e a desconexão com cliente compartilhado é local para não revogar todo o projeto Google. Callback existente /api/v1/workspace.

## Handoff

O executor da frente 1 deve conectar executeGoogleRead/executeGitHubRead por uma ferramenta com política, contexto autorizado, recibo durável e orçamento aplicável; não encaminhar requisições de modelo para a rota de usuário ou ignorar revogação. As funções recebem transporte/credencial somente no backend. O endpoint serve solicitação explícita da sessão, não execução autônoma. Escritas externas genéricas (Gmail, Calendar, Docs/Sheets, GitHub), geração de artefato no Drive, síntese cognitiva de pesquisa e reconciliação com comprovante independente de cobrança ainda exigem ligação aos gates existentes. Nenhuma mudança de flags, segredo, infraestrutura ou deploy nesta entrega.

## Busca e reconciliação

A resposta cognitiva da busca já autorizada pode ser persistida e recuperada com as fontes, sem uma segunda chamada paga. Cada parte deve conter referências sanitizadas no conjunto de fontes. A interface exibe texto como dado externo, não instruções. Isso não é verificação semântica de fatos. A recuperação financeira aceita recibo tardio íntegro do diário independente, liquida pela reserva original e verifica o objeto privado antes de concluir a tarefa. Sem recibo confirmado mantém a incerteza; não reenvia a busca. A integração da busca como ferramenta do chat universal e a obtenção de novos comprovantes do fornecedor permanecem pendentes.

## Escrita Workspace com autorização individual

POST /api/v1/integrations/write suporta prepare/confirm/status para drive.createText, docs.appendText e sheets.appendRows. Em produção, AION_INTEGRATION_WRITES_ENABLED fica disponível por padrão; 0 ou valor inválido desativa. Fora de produção, exige 1. A confirmação HMAC vincula usuário, sessão, parâmetros, prazo e operação; requer CSRF e reautenticação. O alvo precisa ser próprio, privado, do tipo correto e editável via drive.file. A reserva idempotente e o limite de 5 ações/minuto antecedem a chamada externa, o kill switch e a credencial são rechecados antes da execução. Google Docs usa controle de revisão, Sheets usa RAW, Drive marca o arquivo com o ID da operação. Retornos ambíguos ficam UNCERTAIN/PENDING para inspeção, jamais repetidos automaticamente. Não habilita env, OAuth, envio de e-mail ou criação de eventos e issues. O fluxo autônomo depende da política de ferramentas e aprovação persistente do executor central. Reconciliar os efeitos ambíguos por leitura independente do fornecedor permanece pendente.


### Recovering an uncertain Drive text create

The existing Workspace write endpoint accepts an explicit owner-only `reconcileDrive` command with the original operation ID and exact original `drive.createText` input. It uses the existing Origin, CSRF, fresh reauthentication, Drive grant and rollout gate. It issues only list/get requests, then verifies a unique private, owned, nontrashed item with the exact operation property, folder, name, size and provider SHA-256. The DB transition matches the original payload hash and live owner session. Incomplete or ambiguous search, absent checksum or changed content leaves the write unconfirmed; no write is replayed. This does not independently prove unknown Docs or Sheets appends.

Reference: [Google Drive v3 files](https://developers.google.com/workspace/drive/api/reference/rest/v3/files), [files.list](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list), and [search predicates](https://developers.google.com/workspace/drive/api/guides/search-files).

## Encadeamentos consentidos no chat

O leitor aprovado aceita somente Drive por nome exato → Google Docs único (sem paginação ou resultado incompleto) e commits na primeira página de um repositório autorizado → checks do primeiro SHA retornado. O usuário confirma a consulta e o encadeamento; não é autorização geral de leitura. O recurso seguinte vem do resultado validado, não de argumentos livres do modelo. Ambos os escopos de credenciais são revalidados antes e depois de cada leitura e antes de liberar o recibo ao modelo. Cada etapa usa o diário de idempotência existente com uma chave própria e o hash da autorização, dos parâmetros e do resultado; um checkpoint confirmado é reaproveitado, um checkpoint pendente ou incerto bloqueia nova chamada. O resultado do Docs é um trecho explicitamente limitado; não equivale à leitura integral de arquivo longo. A publicação e as provas com OAuth/GitHub reais permanecem separadas.

Runner: uma reserva local não equivale a limite imposto pelo fornecedor. O dispatch autônomo exige transporte que comprove a imposição do teto e receba o teto em micro-USD; o transporte Netlify atual declara explicitamente que não o impõe. O sistema mantém a recuperação de jobs já aceitos e registra recibos de faturamento confirmados. Nenhum flag, timeout ou estimativa transforma o limite em garantia.
