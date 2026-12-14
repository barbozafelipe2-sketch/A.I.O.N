# Fase 05 — escrita externa do Bloco 4/7 (AION-004 + AION-006)

Entregue sobre a main `9e55ae40` (ver commit do bloco). Estado: IMPLEMENTADO
local, testes novos verdes; prova hospedada NÃO TESTADA (sem deploy, sem
credenciais reais nesta rodada).

## AION-004 — Gmail, Calendar, GitHub

- **Gmail send** (`integrations/workspace/gmail.ts`): builder puro
  `buildSendMessageRequest` — RFC 822 montado localmente, base64url,
  destinatários validados, subject/corpo limitados e qualquer CR/LF/NUL em
  campo de cabeçalho é rejeitado (sem injeção de header). Dispatch
  `sendGmailMessage` sobre o transporte injetado da Fase 05, devolvendo a
  projeção da mensagem enviada + `responseHash` (SHA-256 da resposta exata
  do provedor) como recibo verificável.
- **Calendar write** (`integrations/workspace/calendar.ts`):
  `createCalendarEvent` despacha o builder de criação já existente e
  devolve a projeção do evento + `responseHash`, no mesmo formato de
  recibo.
- **GitHub delimitado** (`integrations/github/github.ts`): a única escrita
  é criar issue, e só com o repositório na allowlist do operador
  (`AION_GITHUB_WRITE_ALLOWLIST`, "owner/repo" separados por vírgula,
  comparação case-insensitive). Repo fora da lista é recusado com
  `PERMISSION_DENIED` **antes** de qualquer chamada de rede. Recibo com
  número da issue + `responseHash`.
- **Escopos OAuth** (`integrations/workspace/oauth.ts`): os grants de
  gmail/calendar passam a pedir também `gmail.send` e `calendar.events`
  (leitura + escrita no mesmo consentimento). A checagem de escopo no
  refresh virou conjunto exato por escopo. Grant antigo (só leitura) falha
  fechado com `WRONG_SCOPE` — o dono reconecta e consente o conjunto novo;
  não há upgrade silencioso de escopo.
- Drive/Docs/Sheets já tinham recibo verificável (hosted-write, rodada
  anterior) — nada mudou ali.

## AION-006 — ciclo de imagens até a entrega

- `artifacts/image-artifact.ts`: imagem gerada vira artefato READY de
  primeira classe — sanitização (família provada por magic bytes, limites
  de pixels/bytes, metadados removidos), persistência privada idempotente
  por operation id e registro em `artifacts`/`artifact_versions` com a
  mesma disciplina de fingerprint `F07:<kind>:<sha256>` dos documentos.
  Só png/jpeg persistem (o manifesto não tem gif/webp — essas famílias
  falham fechado, sem reetiquetar).
- `artifacts/approved-job.ts`: no caminho de imagem, a persistência como
  artefato acontece **antes** de journal/settle — uma imagem que existe só
  como bytes crus de capability nunca é confirmada.
- `artifacts/delivery.ts`: `verifyImageBytes` — leitura de imagem verifica
  família sniffada × kind declarado + tamanho/hash do manifesto (o codec
  de documentos não tem kinds de imagem). Com isso a imagem entra na
  biblioteca, no `readPrivate` e na entrega privada ao Drive
  (`deliverArtifact`) como qualquer artefato READY.

## Pendências (dono / hospedado)

1. Reconectar os grants de Gmail/Calendar para consentir os escopos de
   escrita novos (grants antigos param de renovar: `WRONG_SCOPE`).
2. Definir `AION_GITHUB_WRITE_ALLOWLIST` no ambiente hospedado.
3. Homologação hospedada dos adaptadores segue pendente (flags
   `AION_IMAGE_HOMOLOGATED`, `AION_DRIVE_DELIVERY_HOMOLOGATED` etc.) —
   nada foi ligado nesta rodada e nenhum deploy foi feito.
