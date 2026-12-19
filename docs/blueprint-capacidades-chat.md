# O que o modelo consegue acionar pelo chat

Referência — [A.I.O.N. Core](https://docs.google.com/document/d/10cX74komZwznyKc2EQlDMCnwbUymMzvAv-N8TSDjpfY/edit), capítulos 1–20. Comparação com a base e36c75b e as correções desta entrega. As variáveis abaixo refletem a consulta à configuração do site aion-agent no contexto de produção. Variáveis herdadas e credenciais injetadas em execução podem alterar o diagnóstico. Uma opção habilitada não comprova funcionamento externo.

## Prioridades e provas de conclusão

| Blueprint | Caminho real e lacuna | Prova que falta |
|---|---|---|
| §§1, 5, 6, 12.6 — web | O modelo escolhe a leitura pelo sentido da conversa. O servidor fixa a consulta pública antes da chamada. A ferramenta aceita argumentos vazios. Uma pergunta de seguimento pode perder o assunto e o local. A regra de temas em public-search-intent.ts pertence à rota separada de busca. | Perguntar sobre assunto inédito, fazer uma segunda pergunta elíptica e conferir fonte, consulta mínima e custo. Se faltar contexto público, pedir esclarecimento. |
| §§6, 12.7 — integrações | tool-registry.ts registra quatro leitores de chat, sete contratos de skills e quatro categorias de missão. O leitor externo executa uma autorização por turno. O modelo não pode escolher livremente entre Gmail, Calendar, Contacts, Drive, Docs, Sheets e GitHub nem encadear duas leituras externas diferentes. | Oferecer contratos por conta, ação e escopo. Testar localizar um arquivo e ler o documento no mesmo turno, inclusive revogação entre passos. |
| §§3, 17, 20.8 — memória | Memória pessoal e projetos habilitados. platform-executor.ts também exige AION_PERSONAL_CHAT_RECALL_ENABLED e AION_SUMMARY_CHAT_RECALL_ENABLED para recuperação automática. Não apareceram ativos. Em chat de projeto e missão raiz, chat-executor.ts exclui a oferta comum de leituras. | Recuperação entre sessões com consentimento e teste negativo de vazamento entre projetos. |
| §14 — skills | read-tools.ts oferece orçamento, rotinas e âncora conforme aprovação. Memória, prova, catálogo e revisão ainda dependem de /memory, /proof, /skills e /check. | Seleção por linguagem natural, parâmetros validados e recusa quando a aprovação expira. |
| §§4, 7, 18, 20.9 — missões e VIGIA | AION_COGNITIVE_MISSIONS_ENABLED ativo. Em mission-capabilities.ts faltam AION_CHAT_COGNITIVE_MISSIONS_ENABLED, AION_SHARED_CORE_DISPATCH_ENABLED e AION_ROUTINE_SWEEP_ENABLED. O agendamento sozinho não prova execução. | Missão criada pelo chat, retomada após interrupção com aplicativo fechado, entrega única e alerta dentro das preferências. |
| §§6, 10, 12 — ações | AION_MISSION_TOOLS_ENABLED e AION_RUNNER_HOMOLOGATED não apareceram ativos. O plano do operador não executa o worker. Escritas dependem de consentimento e configuração próprios. | Validar alteração em repositório de teste, recibo, custo, cancelamento e revisão. Usar destinatário de teste para escritas aprovadas. |
| §§9, 16 — multimodal | upload-http.ts exige armazenamento privado e Blobs homologado. Essas opções e a homologação de imagem não apareceram ativas. O botão de narração não comprova síntese externa. | Anexar, analisar e recuperar arquivo, gerar imagem e reproduzir voz em dispositivo. |
| §§8, 11, 19, 20 — operação | Testes locais não comprovam saldo, OAuth, disponibilidade de modelos, latência, recuperação do banco nem limites financeiros em produção. | Vincular cada prova ao commit e deploy, conferir o diário e a reconciliação sem repetir efeitos. |

## Busca nesta entrega

O teste de integração search-accounting.test.ts reproduziu a violação de NOT NULL em audit_events.occurred_at antes do envio. Agora percorre o leitor externo, PostgreSQL, reserva, resposta citada e reabertura do recibo. Gateway, diário externo e armazenamento usam substitutos locais. Um turno tem uma busca automática. O resumo citado é dado externo não confiável e não substitui evidência primária. Os detalhes técnicos ficam fora da conversa.

O próximo passo de arquitetura é expor ao mesmo modelo os contratos autorizados por turno. Para consultas contextuais, o servidor deve validar a procedência dos termos antes do envio. Memória privada, anexos e histórico integral não devem ser repassados à web. Um segundo roteador pago por turno contraria o §12.6.
