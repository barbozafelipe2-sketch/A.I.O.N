# Ouvir respostas com ElevenLabs

No projeto Netlify **aion-agent**, defina `ELEVENLABS_API_KEY` como segredo no
escopo **Functions**, contexto **Production**. Defina `ELEVENLABS_VOICE_ID`
com a voz autorizada da conta (Felipe Carioca). Não há substituição automática
por George ou voz nativa quando o ID estiver ausente. Use a permissão mínima
de Text to Speech na chave. Um novo deploy
é necessário para carregar as variáveis. Não use prefixo `VITE_`.

- **Ouvir resposta** envia ID, versão e projeto para a Function dedicada
  `POST /api/v1/chat/narration`, cuja rota própria prevalece sobre o shell
  estático. O servidor verifica sessão, proprietário, origem e CSRF e busca
  o texto concluído, inclusive segmentos ainda não carregados na tela;
  exclui versões substituídas ou arquivadas e revalida a versão antes da
  entrega do MP3. Uma rota ausente ou uma resposta HTML do shell não é
  apresentada como erro do provedor. Não há microfone nem fallback para voz
  nativa. Se Safari bloquear reprodução automática, **Áudio pronto** e
  **Tocar áudio** utilizam o mesmo elemento de áudio montado e os mesmos
  bytes sem nova requisição; o estado de leitura começa somente no evento
  real de reprodução. Parar a leitura preserva a parte pronta em memória;
  trocar a mensagem/projeto, perder a sessão, revisar, arquivar ou sair da
  página cancela a espera e libera o áudio local.
- Somente o texto daquela resposta é enviado à ElevenLabs, sob as condições
  de retenção do plano da conta. Não use o recurso para narrar segredos.
- Gera sob demanda com Flash v2.5, em MP3, até 6.000 caracteres por parte.
  Respostas de até 48.000 caracteres normalizados podem ser narradas em até
  dez partes, cada uma solicitada com um toque. Não há geração automática da
  parte seguinte. Respostas privadas por referência continuam indisponíveis.
  O app mantém o áudio tocado para repetição local; a próxima parte só é
  solicitada após o usuário tocar em **Ouvir próxima parte**.
- Blobs privados reutilizam áudio na mesma versão e voz, inclusive após novo
  deploy; não há URL pública, cache CDN nem histórico de conversa enviado ao
  provedor. O endpoint revalida a autorização a cada reprodução. Objetos em
  `aion-chat-narration-v1` são persistentes; ao encerrar a funcionalidade ou
  atender uma exclusão integral do proprietário, inclua esse store na limpeza.
- Chamadas concorrentes usam uma reserva atômica antes de chamar o provedor.
  Cancelamento constatado antes do envio libera essa reserva sem chamada.
  Se a tentativa ficar incerta, não apagar a reserva sem conciliar o consumo:
  o provedor pode ter cobrado mesmo sem áudio disponível. Pausar a reprodução
  não reverte uma geração que já começou.
- A geração tem cobrança ElevenLabs, independente do chat e da Netlify AI
  Gateway. Deploy previews não geram áudio. O painel de integrações apenas
  confirma presença e formato de configuração; o retorno da ElevenLabs
  distingue autenticação recusada, voz não encontrada, resposta incerta e
  falha de armazenamento, sem expor chave nem dados da resposta externa.
- Homologação: no Safari físico, tocar numa resposta curta em produção
  autorizada, tocar novamente, conferir áudio e somente um evento no provedor.
  Não use conteúdo privado em fixtures nem faça chamada real na CI.
