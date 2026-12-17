# GitHub no A.I.O.N.

- Um link de raiz de repositório público no chat pessoal (ou “Audita o repositório https://github.com/owner/name”) não pede login GitHub. O worker verifica visibilidade pública sem credencial, fixa o commit na branch padrão e passa uma amostra explícita e limitada de arquivos ao Terra. Não usa o Agent Runner, não escreve no GitHub e não afirma auditoria completa.
- O controle `AION_CHAT_PUBLIC_GITHUB_ENABLED=0` desliga essa leitura; o despacho, orçamento, pausa e sessão do A.I.O.N. continuam valendo. Não habilita outros conectores no piloto.
- Configurações → GitHub conecta uma conta separadamente do login Google. Os repositórios privados são descobertos pela interseção das permissões do usuário e da instalação, sem uma lista copiada para a Netlify. A API autenticada expõe inventário e arquivo fixado em commit em modo leitura. O envio automático de conteúdo **privado** ao Terra não faz parte desta entrega.

## Instalação do conector privado

Registre um GitHub App dedicado ao A.I.O.N. com `Contents: Read-only` e `Metadata: Read-only`, sem permissões de gravação. Configure como callback a origem HTTPS do app seguida de `/api/v1/integrations/github`. Instale o app nos repositórios desejados e permita tokens de usuário expirando. Configure apenas no escopo Functions da Netlify: `AION_GITHUB_LINK_CLIENT_ID`, `AION_GITHUB_LINK_CLIENT_SECRET` (segredo) e `AION_GITHUB_LINK_APP_SLUG`. O conector reaproveita as chaves de cifra vigentes `OAUTH_ENCRYPTION_KEYS` e `OAUTH_ACTIVE_VERSION`, sem expor tokens no navegador. A opção “Desconectar deste app” remove as credenciais locais; a remoção da autorização também pode ser feita no GitHub.

Aceite hospedado: uma pergunta sobre um repositório público mostra o commit e as fontes efetivamente lidas sem login do GitHub; um privado sem vínculo não é aberto por esse caminho. No fluxo privado, o botão retorna às Configurações após o consentimento e lista apenas os repos autorizados. Configuração e botão no código não comprovam instalação.
