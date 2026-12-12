# Fase 02: primeira prova local da conversa

Baseline: `3a05c9666f62a6a9a5b874aecdbb4935b1a60894`. Este recorte não fecha a Fase 02 e não é uma implementação do login ou do provedor real. Não registra nenhuma rota na Netlify, não pede novas permissões e não altera o schema.

A prova instancia o handler local com sessão sintética e um modelo determinístico sem rede. Usa as tabelas `conversations` e `messages` já migradas no PostgreSQL 16 descartável. O aceite exige:

- Sem sessão, sem CSRF de escrita ou corpo inválido, nenhuma mensagem admitida.
- Dois envios simultâneos com a mesma chave e conteúdo retornam os mesmos IDs e invocam o simulador uma vez.
- Reutilizar a chave com texto diferente retorna 409; falha da simulação desfaz a transação.
- Uma nova instância do handler e outro pool recuperam os mesmos IDs; a próxima resposta recebe o contexto anterior.
- O segundo usuário não lê os registros do primeiro e pode reutilizar a mesma chave no próprio escopo.

Execute `bash tests/integration/run-local-chat-proof.sh` a partir do checkout, com Node 22+, binários PostgreSQL e o `pg` do lockfile. A porta local 55472 precisa estar livre. A prova usa um novo cluster em modo loopback; não aponte para um banco existente.

O adaptador local é síncrono e deliberadamente não deve receber um provedor real. O próximo recorte é conectar a UI e o backend ao fluxo autenticado e durável e separar admissão/persistência do despacho pelo orçamento e diário já existentes. Streaming, reprocessamento após falha de worker, missões e homologação de Google/Netlify/modelos continuam fora desta prova.

## Prova da interface no Chromium

A interface local é ligada ao mesmo handler do PostgreSQL por um servidor de fixture preso ao loopback. A autenticação nesse servidor é sintética. No viewport de 390 px, o teste perde a primeira confirmação **depois** da gravação, verifica que o texto permanece no compositor, usa o mesmo ID no reenvio, recarrega o navegador e envia outra mensagem com o histórico anterior. Isso não é Safari físico nem login hospedado.

Para rodar, configure `AION_TEST_ESBUILD_PACKAGE` e `AION_TEST_PLAYWRIGHT_PACKAGE` como caminhos de instalações locais autorizadas ou disponibilize os dois pacotes na resolução de módulos. Opcionalmente, indique `AION_TEST_REACT_MODULES` e `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` para uma instalação local de React/Chromium. Rode `bash tests/integration/run-local-chat-proof.sh tests/integration/local-chat-browser.test.mjs`. Nenhuma dependência de teste nova foi adicionada ao lockfile.

## 2026-12-12, 10:30–10:57 Miami: primeira rodada 10/10

Base GitHub: `3a05c9666f62a6a9a5b874aecdbb4935b1a60894`. A prova síncrona anterior é histórica, não é o fluxo da interface atual do fixture. O candidato desta rodada usa **202 → tarefa persistida → resposta persistida fora da requisição → reabertura**. Nenhuma rota de produção foi registrada.

- PostgreSQL descartável demonstrou uma admissão única, perda e replay do recibo após commit, conflito, isolamento de conta e rollback do outbox.
- A mesma conversa volta com paginação e status real. Leitura de segmentos verifica ordem, geração e hash, sem expor a referência privada.
- Em teste distinto, duas tentativas do worker competiram, a tarefa perdeu a posse, reabriu em outro pool na mesma base descartável e terminou com um único recibo. A interface Chromium a 390 px reencontrou a mensagem ainda em fila e depois a única resposta gravada pelo worker de teste; aceitou outro turno.
- Cinco testes do contrato do cérebro, quatro dos controles sintéticos, quatro cenários de PostgreSQL e um cenário de navegador passaram na revalidação. Também passaram checagem TypeScript focada e diff check. Node 22.23.5, PG 16.11, pg 8.23.1. O teste de contrato usou Zod local 3.24.2; o lock 3.25.76 e a suíte completa não foram revalidados.
- Referência visual aprovada orienta a futura interface. Este protótipo valida funcionalidade, não aprova visual dos painéis completos.

**Gate da Fase 02 permanece aberto.** Faltam eventos persistentes e gravação atômica de segmentos, leitura e armazenamento privados de conteúdo longo, controles duráveis de orçamento/diário e missão interna recuperável integrada, além de validação hospedada da sessão, do worker e dos modelos. Nenhuma migração hospedada, publicação, cobrança ou acesso a conta real foi executado. Não avance F03 por calendário.

Revisão: aplique a alteração em cópia limpa da base e confira os testes antes de qualquer integração. A reversão do patch em cópia isolada restaura a árvore-base; o patch não altera schema, CI, App de produção, configuração nem dependências.
