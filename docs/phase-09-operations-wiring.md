# Fase 09 — ligação de métricas, alertas e limites proativos (ponto 8)

Implementação na main dos módulos que existiam só como proposta auditada
na branch `blocos-fase-09` (F09-002/F09-003/F09-005), adaptados ao layout
atual (`src/server/operations/`):

- `proactive-guard.ts` — decisão pura de proatividade (dedupe, relevância,
  aprovação, suborçamento fail-closed, janela silenciosa). Não entrega.
- `operational-alerts.ts` — ponte métricas → guard: recebe o resumo de
  `mission-metrics.ts` e os limites explícitos do operador e produz
  candidatos de alerta (custo confirmado, falhas, p95, tentativas
  incertas). Total de custo desconhecido nunca vira alerta inventado.
- `backup-manifest.ts` — contrato do manifesto de backup (Postgres, Blobs
  e diário) e do plano de restauração ordenado e com bloqueio seletivo;
  é a base do serviço de backup (`backup-service.ts`).

Quem entrega é o serviço de notificações in-app (Fase 08/09): só vereditos
DELIVER do guard viram notificação persistida, com a mesma dedupe key.

Provas locais: `tests/contracts/proactive-guard.test.ts`,
`tests/contracts/backup-manifest.test.ts` (inclui as regressões da
auditoria A-02/A-03/A-05) e `tests/contracts/operational-alerts.test.ts`.
Prova hospedada, scheduler real e restauração executada seguem NÃO
TESTADOS — ver `phase-09-briefing-restore.md` e o serviço de backup.
