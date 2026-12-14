# F05 · Exportar fontes da busca para o Google

O painel Pesquisa pública depende da busca habilitada. O usuário abre uma pesquisa concluída, conecta um serviço, volta ao histórico, cria ou localiza a pasta privada e confirma a exportação. O JSON inclui data e fontes. Docs e Sheets recebem títulos e URLs. Não há compartilhamento automático nem edição de arquivos existentes pelo usuário via AION.

## Configuração do servidor

- Usar PostgreSQL com auth_flows, oauth_credentials e audit_events do esquema atual. Manter login do proprietário e APP_ORIGIN HTTPS.
- Para cada S em DRIVE, DOCS e SHEETS, configurar AION_{S}_CLIENT_ID, AION_{S}_CLIENT_SECRET e AION_{S}_ENABLED=true. Usar projetos OAuth separados entre serviços e do login para isolar revogações. Registrar APP_ORIGIN/api/v1/workspace como retorno exato. Habilitar Drive API em cada projeto e Docs API ou Sheets API conforme o serviço. Solicitar openid e drive.file com consentimento offline.
- OAUTH_ENCRYPTION_KEYS contém objeto JSON com versões como chaves e segredos aleatórios de 32 bytes em Base64 padrão com preenchimento como valores. OAUTH_ACTIVE_VERSION seleciona a versão para novas conexões. Manter versões antigas até reconectar e confirmar a migração. Nunca enviar valores ao navegador.
- Para desligar, revogar antes de desabilitar cada serviço. Em emergência, desligar a flag e remover a concessão na conta Google. Cópias externas permanecem no Drive.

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
