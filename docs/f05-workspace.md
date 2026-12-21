# F05 · Exportar fontes da busca para o Google

O painel Pesquisa pública depende da busca habilitada. O usuário abre uma pesquisa concluída, conecta um serviço, volta ao histórico, cria ou localiza a pasta privada e confirma a exportação. O JSON inclui data e fontes. Docs e Sheets recebem títulos e URLs. Não há compartilhamento automático nem edição de arquivos existentes pelo usuário via AION.

## Configuração do servidor

- Usar PostgreSQL com auth_flows, oauth_credentials e audit_events do esquema atual. Manter login do proprietário e APP_ORIGIN HTTPS.
- Em produção, os seis serviços (DRIVE, DOCS, SHEETS, GMAIL, CALENDAR e CONTACTS) aparecem para conexão quando houver credenciais OAuth e cifra válidas; nenhum serviço fica consentido automaticamente. Pode usar o cliente web existente `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`. Para um cliente dedicado, configurar **ambos** `AION_{S}_CLIENT_ID` e `AION_{S}_CLIENT_SECRET`; não há fallback se apenas um estiver configurado. `AION_{S}_ENABLED=0` (ou `false`) preserva bloqueio explícito por serviço. Fora de produção, habilitar explicitamente com `1` ou `true`.
- No Google Cloud Console do projeto correspondente, adicionar **sem remover o callback de login atual** a URI de redirecionamento autorizada exata `https://aion-agent.netlify.app/api/v1/workspace` (ou o `APP_ORIGIN` HTTPS canônico seguido de `/api/v1/workspace`). Ativar Google Drive API, Google Docs API, Google Sheets API, Gmail API, Google Calendar API e People API. Na tela de consentimento, garantir o proprietário como usuário permitido (quando em Testing, tokens offline de apps externos podem expirar após sete dias; siga as exigências de publicação/verificação do Google). As permissões são solicitadas em consentimentos distintos: `openid` + `drive.file` para Drive/Docs/Sheets, `gmail.readonly` para Gmail (adicionar `gmail.send` somente quando a escrita for autorizada), `calendar.readonly` para Agenda (adicionar `calendar.events` somente para escrita), `contacts.readonly` para Contacts. Não habilitar consentimento incremental entre serviços; o retorno com escopos inesperados é recusado.
- OAUTH_ENCRYPTION_KEYS contém objeto JSON com versões como chaves e segredos aleatórios de 32 bytes em Base64 padrão com preenchimento como valores. OAUTH_ACTIVE_VERSION seleciona a versão para novas conexões. Manter versões antigas até reconectar e confirmar a migração. Nunca enviar valores ao navegador.
- Depois de publicar o código, abrir Configurações → Integrações e recibos e conectar cada serviço pelo consentimento Google do proprietário. O login do A.I.O.N. sozinho nunca autoriza o Workspace; a conta deve concluir cada callback, com estado/PKCE/nonce, identidade e escopo verificados. `OAUTH_ENCRYPTION_KEYS` e a versão ativa são obrigatórios: não reutilizar o segredo de sessão como chave de cifra. Os recursos do Drive permanecem limitados aos arquivos autorizados ao app pelo Google.
- Ao reutilizar o cliente de login (ou outro cliente compartilhado conhecido), “Desconectar do AION” remove apenas a conexão/token local daquele serviço. Para revogar permissões do projeto junto ao Google, use os [aplicativos conectados na conta Google](https://myaccount.google.com/connections); isso pode revogar todos os serviços/clientes daquele projeto. Se revogação independente no provedor for necessária, usar projetos OAuth **distintos** por serviço e do login. Na configuração dedicada e isolada, “Revogar” continua revogando no Google. Cópias externas permanecem no Drive.

Referência do provedor: [OAuth 2.0 Web Server Applications — Google](https://developers.google.com/identity/protocols/oauth2/web-server).

## Roteiro complementar de homologação

1. Conferir flags desligadas, sessão ausente, CSRF incorreto e reautenticação vencida. Nenhuma escrita deve ocorrer.
2. Conectar cada serviço isoladamente, cancelar consentimento, trocar conta, repetir callback e testar estado vencido. Apenas o retorno válido da mesma sessão pode vincular a conta.
3. Conferir renovação, rotação de chave, reconexão e revogação. Verificar que logs, navegador e recibos não contêm tokens.
4. Criar pasta duas vezes. Confirmar uma pasta por serviço. Compartilhar ou mover a pasta para a lixeira e verificar bloqueio de nova exportação.
5. Tentar tarefa de outro usuário, tarefa pendente e ID de pasta adulterado. Nenhum arquivo deve ser criado.
6. Exportar pesquisa com acentos, emoji e título iniciado por sinal de igual. Conferir JSON, parágrafos no Docs e células de texto literal no Sheets. Conferir link e evento WORKSPACE_VERIFIED.
7. Repetir em duas abas e interromper após criação. Reabrir pelo histórico e conferir uma única cópia e o mesmo recibo. Alterar conteúdo e confirmar que divergência bloqueia a confirmação.
8. Simular falha antes da criação e entre criação da planilha e preenchimento. A reserva impede recriação automática. Conferir eventos WORKSPACE_RESERVED e WORKSPACE_CREATED e o Drive manualmente. Uma reserva sem arquivo ou planilha incompleta exige conciliação operacional. Não apagar o histórico nem repetir a escrita às cegas.

[Roteiro geral das fases 00 a 10](roteiro-validacao-00-10.md)

Production Workspace write routes and mission tools use the same enabled-by-default availability policy and respect explicit disable switches. This does not grant Google permissions or approve any write: the scoped consent and operation-specific approval, journal and receipt still apply. GitHub issue writes keep their separate flag.
