# Integrações do chat e das missões

## Consultas no chat pessoal

Em **Fonte da mensagem**, escolha o serviço e a operação. Confira os parâmetros, marque a autorização para compartilhar o resultado com o modelo e envie a pergunta. O chat aceita uma fonte por mensagem, sem anexos e fora de projetos. A seleção é explícita. O texto livre sozinho não autoriza uma consulta privada.

A consulta usa o executor completo com sessão recente, `AION_INTEGRATION_READS_ENABLED=1` e `AION_CHAT_EXTERNAL_READS_ENABLED=1`. O piloto do proprietário não libera essas leituras privadas. Consultas Google exigem consentimento do serviço correspondente. O cliente OAuth usa o prefixo AION seguido do serviço em maiúsculas e dos campos ENABLED, CLIENT_ID e CLIENT_SECRET. ENABLED aceita 1 ou true. Confira também a chave de criptografia ativa e a origem HTTPS. Drive, Docs e Sheets continuam limitados aos arquivos autorizados pelo escopo drive.file.

As consultas de issues, PRs, commits e verificações usam a instalação do GitHub App e a lista de repositórios autorizados. O resumo de repositório usa a conta vinculada quando disponível. O resumo público é anônimo. A rota direta mantém sessão, reautenticação, CSRF e limite de requisições.

Em caso de interrupção, confira o histórico antes de tentar novamente. A aba mantém os parâmetros do envio pendente até a confirmação ou remoção. Uma nova tentativa pede autorização e reutiliza o identificador e os parâmetros originais.

## Escritas em Missões

Use **Capacidade opcional** para criar um arquivo de texto no Drive ou acrescentar linhas no Sheets. Cole as linhas da planilha com tabulações entre as colunas. Confira o destino e os valores antes de aprovar. O fluxo exige fila de missões, consentimento, autorização de escrita e homologação de custo. Em caso de resultado incerto, confira o recibo antes de iniciar outra operação.

## Verificação

1. Confira o estado local das integrações e os diagnósticos do chat. Um serviço configurado ainda precisa de uma prova de execução no ambiente hospedado.
2. Em uma conta autorizada, use uma planilha de teste com dados sintéticos. Leia um intervalo conhecido e confira a resposta. Repita sem consentimento e confirme que nenhuma mensagem foi enviada.
3. Registre uma missão de escrita para a planilha de teste. Confira que ela aguarda aprovação e que o recibo final corresponde a uma única alteração.
4. Confira as operações pendentes e o orçamento. O Runner automático permanece bloqueado enquanto o provedor não assegurar um limite de gasto por execução.
