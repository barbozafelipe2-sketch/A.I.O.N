# Correções de uso e diagnóstico

- A abertura do app para de esperar pela sessão depois de 10 segundos e oferece nova tentativa. Os dados privados continuam dependendo de uma sessão verificável pela rede.
- Cada versão do service worker prepara HTML, manifesto, ícone e seus assets versionados JS/CSS/fontes. A navegação offline usa a versão coerente do shell; APIs, funções e dados privados não são cacheados. Se um asset do novo build vier incorreto, o worker antigo permanece ativo.
- Um rascunho pode ser salvo explicitamente nesta aba por até 12 horas. Pode ser apagado ou trazido para o editor após o login. Nunca entra na fila sem Enviar.
- Os controles de arquivo refletem o armazenamento privado real. Câmera/fotos guardam arquivos privados e não simulam análise visual. Arquivos de texto só são anexados se a capacidade estiver habilitada e o objeto tiver passado pelos controles existentes. Escopo de projeto não é substituído por armazenamento da conta.
- Ajuda e configurações mostram o pré-requisito de Runner/voz/filas, sem fazer chamadas pagas. Um serviço configurado não é o mesmo que um serviço homologado. Google continua exigindo autorização aplicável, e Runner exige escopo e comprovantes do worker. Voz mantém cache privado, sessão do titular e prevenção de tentativas duplicadas.

A correção de fila preservando o histórico está no pai f152c4d. O reset é ação explícita do dono, não consequência de um refresh ou da publicação. Os testes locais/CI usam dados sintéticos, sem simular que a integração real respondeu.
