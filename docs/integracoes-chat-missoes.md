# Integrações do chat e das missões

## Consultas no chat pessoal

Em **Fonte da mensagem**, a opção **Automática** identifica uma consulta a partir de expressões em português. Por exemplo, “Minha agenda amanhã” preenche o próximo dia no horário local. Escolha outra fonte ou “Sem consulta adicional” para substituir a sugestão. Confira os parâmetros, marque a autorização para compartilhar o resultado com o modelo e envie a pergunta. O chat aceita uma fonte por mensagem, sem anexos e fora de projetos. O texto livre sozinho não autoriza uma consulta privada.

A consulta usa o executor completo com sessão recente, `AION_INTEGRATION_READS_ENABLED=1` e `AION_CHAT_EXTERNAL_READS_ENABLED=1`. O piloto do proprietário não libera essas leituras privadas. Consultas Google exigem consentimento do serviço correspondente. O cliente OAuth usa o prefixo AION seguido do serviço em maiúsculas e dos campos ENABLED, CLIENT_ID e CLIENT_SECRET. ENABLED aceita 1 ou true. Confira também a chave de criptografia ativa e a origem HTTPS. Drive, Docs e Sheets continuam limitados aos arquivos autorizados pelo escopo drive.file.

As consultas de issues, PRs, commits e verificações usam a instalação do GitHub App e a lista de repositórios autorizados. O resumo de repositório usa a conta vinculada quando disponível. O resumo público é anônimo. A rota direta mantém sessão, reautenticação, CSRF e limite de requisições.

Em caso de interrupção, confira o histórico antes de tentar novamente. A aba mantém os parâmetros do envio pendente até a confirmação ou remoção. Uma nova tentativa pede autorização e reutiliza o identificador e os parâmetros originais.

## Escritas em Missões

A opção automática identifica uma capacidade pelo objetivo. Por exemplo, “Corrija o bug no código” seleciona o Runner quando disponível. Você pode substituir a escolha. Use **Capacidade opcional** para criar um arquivo de texto no Drive ou acrescentar linhas no Sheets. Cole as linhas da planilha com tabulações entre as colunas. Confira o destino e os valores antes de aprovar. O fluxo exige fila de missões, consentimento, autorização de escrita e homologação de custo. Em caso de resultado incerto, confira o recibo antes de iniciar outra operação.

## Verificação

1. Confira o estado local das integrações e os diagnósticos do chat. Um serviço configurado ainda precisa de uma prova de execução no ambiente hospedado.
2. Em uma conta autorizada, use uma planilha de teste com dados sintéticos. Leia um intervalo conhecido e confira a resposta. Repita sem consentimento e confirme que nenhuma mensagem foi enviada.
3. Registre uma missão de escrita para a planilha de teste. Confira que ela aguarda aprovação e que o recibo final corresponde a uma única alteração.
4. Confira as operações pendentes e o orçamento. O Runner aceita trabalhos sem garantia de teto do provedor. A Netlify pode cobrar acima do valor reservado. Cada trabalho exige aprovação. Publique o app e o worker privado atualizados juntos, valide a configuração descrita em `workers/netlify-agent-runner/README.md` e confira o SHA da branch-base remota antes de aprovar. Se o despacho ficar incerto, preserve o registro da operação para conciliação.

### Como ler o diagnóstico

O painel distingue o diagnóstico local do Gateway do diagnóstico da faixa de chat com execução paga. Este último informa o primeiro pré-requisito ausente (ambiente, executor, homologações, transporte ou admissão). Configuração encontrada não confirma saldo, resposta do modelo ou execução no provedor. O estado do piloto do proprietário é separado.

Além das suítes principais, a CI roda o contrato do modelo, a política de operações e um ensaio local de restauração do histórico e entrega única de briefing. A restauração e o briefing usam bancos descartáveis separados; nenhum chama provedor externo ou comprova entrega em produção.
