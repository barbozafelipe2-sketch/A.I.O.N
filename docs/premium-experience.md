# Premium Experience 2.0

A evolução visual usa a edição operacional do [Blueprint A.I.O.N. Core](https://docs.google.com/document/d/10cX74komZwznyKc2EQlDMCnwbUymMzvAv-N8TSDjpfY/edit), especialmente capítulos 5, 7, 9, 12 e 20. O conceito visual complementa o Blueprint, não o substitui.

## Primeira entrega

- Fases 1–2: tokens, primitivas acessíveis e indicador cognitivo local. Logo A luminosa preservada. O indicador distingue fila, processamento real e entrada/saída de voz; não deduz atividade do modelo de um recibo de admissão.
- Fases 3–5, parte: navegação principal com URLs de área, voltar/avançar, guia inferior no telefone, painel opcional em monitor largo, safe areas, apresentação de login Google e melhoria no compositor. A conversa pessoal continua montada durante a navegação, mantendo rascunhos e recibos existentes. Sem banner de saudação, atalhos de ferramenta no rodapé ou botão fixo de parada; o comando digitado e a confirmação específica existentes continuam intactos.
- Fase 6, parte: painel de atividade recolhível usa o carregamento existente. Um item apenas aguardando ou já terminado não vira uma missão em execução.
- Nenhum endpoint, worker, fila, provedor, orçamento, autorização, callback, consentimento ou flag é alterado.

## O que ainda não se considera concluído

Onboarding, destinos parametrizados, rascunhos de todos os workspaces, visualizações operacionais completas de projetos/missões/rotinas, memória/lista de artefatos, configurações e notificações, e acessibilidade/performance do produto inteiro. Só oferecer links diretos quando houver busca autenticada pelo ID e ações quando suportadas pelo contrato. Um percentual de progresso só pode vir das etapas do plano vigente. Nunca inventar notificações, integrações válidas, rotas ou botões de efeito.

A homologação do release continua separada de ensaio local. Exige navegação e teclado no Safari físico, PWA, VoiceOver, validação autenticada no SHA hospedado, e prova de resposta persistida com o navegador fechado sem duplicar entrega ou débito, além do checklist operacional.

## Regressão local

Execute `npm run check`. Para o ensaio opt-in da interface construída, defina `PLAYWRIGHT_PACKAGE` (caminho do Playwright instalado) e `CHROMIUM` (executável Chromium) e execute `node scripts/check-premium-shell-browser.mjs` na raiz. O ensaio instala um servidor HTTP apenas na interface de loopback, fornece sessão e recibos sintéticos, bloqueia tráfego externo e verifica navegação, rascunho, foco, painel, percursos responsivos e zero POSTs. Não usa credenciais, não testa OAuth real e não acessa o worker de produção.

## Biblioteca e carregamento sob demanda

A biblioteca abre em lista (nomes e ações legíveis no iPhone), com grade opcional, filtros restritos aos arquivos carregados e consulta de prévia só a pedido. O escopo e a versão são conferidos no retorno; download continua autenticado. O seletor indica quando o conjunto de projetos é parcial. A paginação preserva resultados em falhas transitórias.

As áreas secundárias carregam sob demanda; a conversa permanece montada mesmo se um módulo secundário não carregar. O teste de shell aborta deliberadamente o módulo de Projetos em loopback e verifica recuperação do mesmo rascunho. A meta de 300 kB permanece aberta; não confundir tamanho bruto do arquivo inicial com Lighthouse ou tempo no Safari.

Para a regressão isolada da biblioteca também use `AION_TEST_LIBRARY_BROWSER=1 node --test tests/integration/library-pane-browser.test.mjs`, com caminho do Playwright em `AION_TEST_PLAYWRIGHT_PACKAGE` e Chromium em `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` se necessário.

## Painel de atividade

No painel aberto, as entregas pessoais consultam uma única página da biblioteca (até 12 registros) e mostram até três arquivos produzidos, não anexos enviados. Não há consulta de arquivos com o painel fechado nem outro timer. Não há mistura de projetos ou link de prévia novo: a ação abre a biblioteca autorizada. Quando uma fonte de missões falha, o painel sinaliza visão parcial e continua mostrando as aprovações confirmadas na fonte que respondeu.

## Workspace de projeto por URL

A rota `/projects/:id` busca o projeto pela API autenticada existente, sem depender da página atual da lista. A resposta deve identificar o mesmo projeto ativo antes de montar chat, histórico, memória e compartilhamento. Voltar, recarregar e alternar projetos não reaproveitam resultados atrasados de outro workspace. Login por Google mantém a lista de projetos como destino permitido. Não foram acrescentadas rotinas ou missões de projeto sem contrato. O chat de projeto visível participa da proteção contra atualização da PWA.

## Missões: grupos e progresso real

Os filtros de Missões por objetivo e Auditorias de rotinas só classificam as listas já retornadas, sem criar nova consulta nem ampliar escopo. Estados desconhecidos continuam visíveis em Todas. Uma missão que aguarda ferramenta, custo ou aprovação não é contada como execução ativa. O detalhe mostra etapas registradas do plano vigente; se não há etapas, não há percentual nem 0/0. Não muda regras de aprovação, controle, trabalho em segundo plano ou recuperação. A prova em Chromium usa dados sintéticos, sem gravar ou disparar missões.

## Rotinas e notificações

Rotinas distingue autorização pendente, vencida ou revogada de um agendamento ativo ou pausado, sem inferir atividade do worker. O filtro de agenda é só para rotinas de calendário; condições continuam disponíveis em Todas e, quando aplicável, em Aprovações. A aprovação, ativação, pausa, execução manual e a leitura sob demanda do histórico ainda passam pelos contratos existentes.

Notificações mantém a última lista confirmada durante atualizações transitórias, identifica dados desatualizados em falhas e descarta o retrato anterior se o acesso for negado. A lista não substitui o contador do servidor, e marcar como lida continua sendo confirmado pela releitura.

### Ajuste a partir das referências de desktop e iPhone (18/12)

- Home desktop: três zonas, identidade orbital sem raster, ações rápidas alinhadas ao compositor e atividade recolhível. O mockup orienta a composição, não serve de fonte de missões, arquivos, perfil ou status.
- Conversa: texto aparece no histórico; respostas privadas segmentadas são recuperadas perto da área visível, com leitura automática limitada e download explícito para arquivos. A autenticação e o escopo existentes das rotas permanecem intactos. O usuário ainda pode tentar novamente após falha e ler respostas muito longas em partes.
- Privacidade fica em Configurações. Não removemos o verificador nem mudamos envio, ações de revisão, áudio ou login. A marca no login agora é vetorial por CSS, sem fundo retangular.
- Layout compartilhado: conteúdo acima dos efeitos; contraste, área de toque, foco no teclado e menos bordas competindo com a leitura. Navegação inferior libera espaço enquanto o compositor recebe foco.
- Referências de interação: [Apple, Layout](https://developer.apple.com/design/human-interface-guidelines/layout), [Linear, hierarquia visual](https://linear.app/now/behind-the-latest-design-refresh) e [IBM Carbon, chat](https://carbondesignsystem.com/community/patterns/chatbot/overview/).
- A regressão Chromium usa sessão e respostas sintéticas. Não substitui o Safari físico, não confirma autenticação real ou narração hospedada e não implica publicação.
