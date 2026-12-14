# Bloco 5/7 — VIGIA e autonomia real (auditoria e provas)

Auditoria do bloco 5/7 do plano de conclusão (2026-12-14) sobre a main
`0810fe2`. Os quatro comportamentos foram conferidos no código e nas
provas existentes; o que já funcionava não foi reescrito. Este documento
registra onde cada comportamento mora, o que o prova e o que continua
dependendo de decisão ou de prova hospedada.

## 1. Rotinas validadas (disparo, execução, registro)

- Disparo: `sweepDue` (`src/server/routines/scheduler.ts`) seleciona no
  máximo 8 rotinas vencidas por invocação, com rotação da linha inicial a
  cada 15 minutos; `claimDue` admite em uma transação (trava da rotina,
  aprovação ROUTINE_ACTIVATE viva, cursor e janela de atraso na mesma
  transação, ocorrência idempotente por `(routine_id, time_identity)`).
- Execução: `runLocalTick` (`tick.ts`) compõe admissão → claims
  coalescidos (piloto) → `runVigia` → missões de histórico → condições
  locais (piloto). Falhas parciais viram `ROUTINE_SWEEP_PARTIAL_<n>` /
  `ROUTINE_CONDITION_SWEEP_PARTIAL_<n>` depois que os pares rodam.
- Registro: `task_events`, `audit_events`, `occurrences` e a leitura
  verificada em `readHistoryResults` / API de resultados.
- Falhas pré-existentes de `tests/unit/routine-sweep-pilot.test.ts`:
  na base da auditoria anterior (`a241c85`) o fixture do piloto não
  definia `APP_ENV=staging` nem `AION_AUTH_DB_ENABLED=1`, duas chaves que
  `privateRoutinePilotReady` exige antes de consultar o banco — os dois
  testes que dependem de `ready=true` falhavam por fixture incompleto,
  não por comportamento. A correção entrou na main antes desta base
  (`0810fe2`); aqui o arquivo passa isolado (3 execuções) e na suíte.

## 2. Missões simultâneas

- Toda reivindicação é transacional com `FOR UPDATE ... SKIP LOCKED`,
  cerca (`fence`) crescente e lease de 60 s (`vigia.ts`,
  `missions/history.ts`): invocações concorrentes do sweep, `run-now`
  manual e eventos hospedados não reivindicam a mesma tarefa nem repetem
  efeito já commitado.
- Justiça de fila: missões de histórico ordenam por
  `last_served_at NULLS FIRST, created_at, id` (round-robin);
  `dispatchCoreTurn` adiciona envelhecimento de 60 s, teto por lane e
  teto global de rodadas/candidatos; `sweepDue` e `runMaintenanceLanes`
  rotacionam o ponto de partida a cada 15 minutos.
- Provas: `tests/integration/vigia-offline.test.ts` (CI, Postgres real)
  executa 20 `claimDue` concorrentes sobre o mesmo slot e exige zero
  admissões duplicadas; `tests/unit/maintenance-lanes.test.ts` prova
  rotação e isolamento de falhas entre lanes;
  `tests/unit/routine-sweep-lanes.test.ts` prova rotinas e briefing na
  mesma invocação e a lane de briefing falhando sem bloquear a de
  rotinas.

## 3. Retomada sem repetir efeitos

- Ocorrência de rotina interrompida: o lease expira e a próxima varredura
  reivindica a mesma tarefa com `LEASE_RECOVERED`; a entrada é
  reconstruída deterministicamente de ocorrência + revisão + aprovação e
  o checkpoint gravado antes do efeito é conferido
  (`CHECKPOINT_CHANGED` aborta). O commit final (step, task, ocorrência,
  outbox, evento) é atômico — crash antes do commit não deixa efeito,
  crash depois deixa a tarefa terminal e uma segunda finalização é
  ignorada.
- Missões de histórico: um passo por transação; evidência, checkpoint e
  transição commitam juntos, e o avanço seguinte continua do primeiro
  passo pendente cuja dependência completou.
- Chat hospedado: `sweepHostedQueue` retoma leases expirados
  (`resumePreEffect`), expira o irrecuperável e re-publica wakes
  perdidos após 3 minutos; provado em
  `tests/unit/hosted-recovery-isolation.test.ts` e, com processos reais
  mortos por SIGKILL, em `tests/integration/vigia-interruptions.test.ts`
  (CI).

## 4. Funcionamento com o aplicativo fechado

O caminho em segundo plano existe e é independente de sessão aberta:

- `netlify/functions/routine-sweep.ts` é uma função agendada do Netlify
  (`schedule: "*/15 * * * *"`), a única agendada do repositório; ela roda
  as lanes de manutenção (rotinas, briefing, exportações, produção de
  artefatos, limpeza de órfãos, objetivos, recuperação de chat, dispatch
  compartilhado, web push) com rotação e isolamento por lane.
- Eventos `@netlify/async-workloads` (`aion.chat.wake.v1`,
  `aion.chat.recover.v1`, `aion.mission.tool.v1`) executam chat e
  ferramentas sem o app aberto; a recuperação também roda dentro do
  sweep agendado (lane `CHAT_RECOVERY`).

Bloqueio exato (decisão do dono, não código): a ativação é por flags de
ambiente do site Netlify e por deploy da main atual — a produção
permanece no commit homologado até o bloco 7/7. Para ligar o caminho
local em produção: `AION_ROUTINE_SWEEP_ENABLED=1`,
`AION_ROUTINE_WORKER_ENABLED=1` e `AION_HISTORY_MISSIONS_ENABLED=1`
(opcionalmente `AION_DAILY_BRIEFING_ENABLED=1`,
`AION_OBJECTIVE_MISSIONS_ENABLED=1`,
`AION_HOSTED_CHAT_RECOVERY_ENABLED=1`). O caminho compartilhado exige,
adicionalmente, `AION_SHARED_CORE_DISPATCH_ENABLED=1` com `APP_ENV=
production` e os portões de homologação do executor hospedado
(`platformExecutorEnabled`/`paidExecutionEnabled`). Sem deploy e sem as
flags, o sweep publicado não executa lanes — comportamento intencional
documentado em `phase-04-routine-claim.md`.

## Validação deste bloco

- Suíte local (`npm test`): baseline `0810fe2` 480/480; com os novos
  testes deste bloco, 499/499 (ver relatório do commit).
- Novos testes unitários: `maintenance-lanes.test.ts` (4),
  `routine-tick.test.ts` (8), `routine-sweep-lanes.test.ts` (5),
  `core-dispatch-gate.test.ts` (2).
- NÃO TESTADO localmente: `tests/integration/*` (exigem Postgres 16
  descartável, indisponível nesta VM; o CI executa
  `routine-claim`, `vigia-offline`, `vigia-interruptions` e
  `return-journey` com o serviço `postgres:16`), prova hospedada do
  sweep agendado e execução com o app fechado em dispositivo real —
  homologação dos blocos 6/7 e 7/7.
