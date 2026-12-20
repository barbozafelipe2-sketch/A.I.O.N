# Ouvir respostas com ElevenLabs

No projeto Netlify **aion-agent**, defina `ELEVENLABS_API_KEY` como segredo no
escopo **Functions**, contexto **Production**. Opcional: `ELEVENLABS_VOICE_ID`
(ID de uma voz acessível à conta; se omitido, usa George). A chave deve permitir
somente Text to Speech; configure um limite de créditos nela. Um novo deploy
é necessário para carregar as variáveis. Não use prefixo `VITE_`.

- **Ouvir resposta** envia ID, versão e projeto; o servidor verifica sessão,
  proprietário, origem e CSRF e busca o texto concluído. Não há microfone nem
  fallback para voz nativa. Se Safari bloquear reprodução automática, o botão
  **Tocar áudio** utiliza o mesmo áudio sem nova requisição.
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
  Se a tentativa ficar incerta, não apagar a reserva sem conciliar o consumo:
  o provedor pode ter cobrado mesmo sem áudio disponível. Pausar a reprodução
  não reverte uma geração que já começou.
- A geração tem cobrança ElevenLabs, independente do chat e da Netlify AI
  Gateway. Deploy previews não geram áudio.
- Homologação: no Safari físico, tocar numa resposta curta em produção
  autorizada, tocar novamente, conferir áudio e somente um evento no provedor.
  Não use conteúdo privado em fixtures nem faça chamada real na CI.
