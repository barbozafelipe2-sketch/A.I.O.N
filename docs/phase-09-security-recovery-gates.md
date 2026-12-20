# Bloco 4/5 — Segurança, verificação independente, orçamento e recuperação

Entregue sobre a main `918b3e24` (ver commit do bloco). Fecha os itens de
CÓDIGO do bloco 6/7 da auditoria 🦉 de 14/12/2026 (AION-005 e AION-007).
Estado: IMPLEMENTADO em código; a prova hospedada de restauração integral
segue pendente de homologação (ver fim).

## 1. Secret scan no CI (AION-007)

O workflow `.github/workflows/ci.yml` não usa mais a verificação antiga
por grep (dois padrões manuais sobre `.env.example` e `dist/`). O passo
agora executa `node scripts/secret-scan.mjs` — a varredura abrangente já
existente no repo (formas de token de provedor + atribuições suspeitas,
sobre a árvore e sobre o bundle) — e o passo falha o job quando há
achado. Sem duplicação: o grep antigo saiu.

Pré-condição encontrada e corrigida nesta entrega: a suíte reprovava no
scan novo por uma fixture fora da convenção do repo —
`tests/unit/platform-executor-diagnostics.test.ts` usava valores
`synthetic-*` em campos de credencial. Os valores viraram `fixture-*`
(convenção documentada no próprio `secret-scan.mjs`); a semântica dos
testes não muda (só a não-vacuidade dos valores importa ali) e a
varredura passa limpa sobre a árvore atual.

## 2. Auditoria de dependências bloqueante (AION-007)

O passo de auditoria do CI mantém o relatório JSON no log (linhas
`AION_AUDIT` / `AION_AUDIT_HIGH`) e agora termina com
`npm audit --omit=dev --audit-level=high` SEM `|| true`: vulnerabilidade
high/critical em dependência de produção reprova o CI. Moderate ou
abaixo continua visível no relatório, sem bloquear.

## 3. Verificação independente local

`npm run check` passa a terminar com `npm run security:secrets`
(`node scripts/secret-scan.mjs`), depois do build — a mesma varredura do
CI roda na máquina do desenvolvedor, sobre a árvore e o bundle gerado,
sem duplicar a implementação.

## 4. Recuperação — cápsulas encadeadas (AION-005)

Verificado nesta entrega: o caminho já estava implementado em
`src/server/operations/private-backup-capsule.ts` sobre esta main —
`captureChain`/`restoreChain`:

- o teto de 16 MiB é POR CÁPSULA (128 chunks); a cadeia empacota o
  snapshot em até 64 segmentos selados (até ~1 GiB), cada um com seu
  próprio manifesto, sob um manifesto-raiz selado (`/chain`) gravado por
  ÚLTIMO — segmentos sem raiz são órfãos, nunca um backup;
- o manifesto-raiz carrega, por segmento: `capsuleSha256`,
  `manifestHash`, `totalBytes`, `chunkCount`; e, do conjunto:
  `manifestHash` sobre a união das entradas, `totalBytes`, `chunkCount`;
- a restauração revalida a âncora da raiz, CADA manifesto de segmento e
  CADA chunk (hash + tamanho) ANTES de reservar o alvo; o staging sobe
  em quarentena com permit, confere o digest de cada fatia na leitura de
  volta e só comita com a reconciliação pós-restauração limpa
  (`reconcileRestored`). Qualquer divergência aborta o staging — os
  dados vivos nunca são tocados pela restauração (o alvo é isolado e o
  resultado nasce `RESTORED_IN_QUARANTINE`, com dispatch desligado).

O que esta entrega adiciona é a cobertura que faltava em
`tests/contracts/private-backup-capsule-chaos.test.ts`: cápsula
faltante. Já havia corrupção de raiz, corrupção de chunk em segmento
posterior, captura interrompida e perda de fatia antes da reconciliação;
agora também: manifesto de segmento ausente, chunk ausente em segmento
posterior e manifesto-raiz ausente — todos rejeitados ANTES de o alvo
ser reservado.

Compatibilidade: o caminho de cápsula única (`capture`/`restore`,
âncora `/manifest`) permanece intacto — backups antigos de cápsula
única continuam restauráveis pelo caminho original.

### Separação manifesto × cópia restaurável (Fase 09–10)

O que já estava separado antes desta rodada: o serviço de backup em
nível de metadados (`backup-service.ts`) já guarda seus manifestos como
documentos próprios na Blobs store dedicada `aion-backup-manifests-v1`
(`backup-manifest-store.ts`, com catálogo `listSnapshots`) — esse
manifesto é de estado/digest, não é a cópia restaurável. Na cápsula DR
(byte-level), porém, o manifesto vivia apenas selado DENTRO do arquivo
da cópia (`/manifest`, raiz `/chain`), sem registro localizável: não
havia como inventariar um backup de cápsula nem lê-lo sem conhecer a
âncora retornada na captura, e o `inspect` baixava e verificava TODOS
os chunks.

O que esta rodada separa, em `private-backup-capsule.ts`:

- `capture`/`captureChain` gravam por ÚLTIMO um registro de manifesto
  próprio e selado em `<prefixo>/index`: identidade do backup (escopo),
  tipo (SINGLE/CHAIN), âncora, `manifestHash`, totais e — por tipo — a
  lista de entradas (cápsula única) ou a tabela de segmentos (cadeia).
  NENHUM byte de chunk entra no registro;
- `inspectManifest(scope)` lê SOMENTE esse registro (uma única busca no
  arquivo), revalida a estrutura (o hash do manifesto é recalculado das
  entradas; a tabela de segmentos precisa somar os totais) e devolve o
  índice — inventariar/verificar o manifesto não baixa cápsula nenhuma;
- `restore`/`restoreChain`/`inspect` conferem o registro contra o
  manifesto/raiz selado ANTES de reservar o alvo: registro divergente
  (tipo, âncora, hash, totais ou tabela de segmentos) falha fechado com
  `BACKUP_MANIFEST_RECORD_MISMATCH`; registro corrompido também falha
  fechado na abertura/validação;
- compatibilidade: backup sem registro (capturado antes da separação)
  segue restaurável pelo manifesto selado, como antes — e o
  `inspectManifest` o reporta como `BACKUP_MANIFEST_RECORD_MISSING`,
  sem inventar índice.

Cobertura nova: `tests/contracts/private-backup-capsule-manifest-record.test.ts`
(leitura do registro sem tocar nas cápsulas — única e cadeia —,
divergência e corrupção falhando antes da reserva, legado sem registro
restaurável, captura interrompida sem registro).

## 5. Orçamento — verificação de reserva órfã

Verificação dirigida sobre os caminhos de reserva atuais, sem gap
encontrado — nenhum código novo foi criado aqui:

- `BudgetLedger` (memória): todo caminho de falha de
  `executeWithControls` termina em settle, release com prova ou
  UNCERTAIN reconciliável; a varredura de expiração
  (`expireStaleReservations`, TTL de 15 min) leva HELD vencida a
  UNCERTAIN — fundos seguem retidos por desenho, nunca liberados sem
  prova — e `reconcileByOperation` resolve por operation id. Cobertura:
  `tests/unit/budget-failure-paths.test.ts`.
- Caminho durável (Postgres): `reserve` é transacional (buckets +
  reserva HELD + attempt RESERVED + auditoria na mesma transação);
  `releaseLockedHold`/`releaseBeforeDispatch` liberam a reserva que
  nunca despachou; `DurableDispatch.markUncertain` é chamado por todos
  os executores em falha pós-autorização (chat-executor,
  mission-tool-runtime — inclusive na recuperação de linha encontrada em
  DISPATCHING —, search accounting, approved-job) e `settle` fecha por
  recibo confirmado. Um hold HELD/UNCERTAIN bloqueia a reativação do
  dispatch (`RECONCILIATION_REQUIRED` em `PostgresControls.setDispatch`):
  reserva travada nunca é ignorada em silêncio.

## Pendente (homologação, fora deste bloco)

- Prova hospedada de restauração integral a partir das cápsulas, com
  retomada segura da operação (Fase 10 / bloco 5/5).
- Primeira execução do CI com os novos gates é a evidência de ativação
  do item 2 (o endpoint de auditoria do npm não é acessível da VM de
  desenvolvimento; o gate roda nos runners do GitHub).
- A captura continua exigindo a interrupção coordenada dos escritores;
  a cápsula individual segue limitada a 16 MiB — a cadeia remove o teto
  do backup total, não o da cápsula.


## Convergência final — lote 5

O inventário continua explicitamente METADATA_INVENTORY, não uma cópia recuperável. Quando uma nova captura seria necessária, a automação primeiro procura um manifesto imutável que tenha sobrevivido à interrupção antes do CAS e repara o ponteiro monotonicamente. Ponteiro pendente/corrompido falha fechado; retenção nunca é executada para ocultar perda. Catálogo limitado a 4.096 manifestos por operação; excesso requer intervenção, não truncamento silencioso. O plano de recuperação rejeita soma de bytes adulterada/insegura e contagem inválida de replay. A cápsula privada e o procedimento de quarentena permanecem separados; restauração hospedada com dados reais é ainda uma evidência exigida, não obtida por esse código.

No ledger de referência em memória, limites, tentativas e valores monetários precisam caber com exatidão em inteiros seguros. O replay de evento de cobrança só é idempotente se corresponder à mesma reserva, custo e precisão; divergências não liberam fundos nem criam uma segunda cobrança. O ledger PostgreSQL existente já vincula o recibo e a reserva e permanece o caminho durável.


Complemento da memória: o endpoint /api/v1/memory/consolidate aceita fromSeq/throughSeq inclusivos. Cada janela tem no máximo 1.000 mensagens elegíveis, manifesto de IDs e transação própria; repetir uma janela com fontes idênticas retorna seu ID. Uma conversa de 2.500 mensagens pode ser consolidada em três janelas e retomada na próxima sequência; não confundir manifesto de cobertura com digest integral. O extrato de tamanho limitado informa quando omite fontes; a busca lexical existente recupera a fonte autorizada. Não há embeddings nem fusão semântica hierárquica automática.
