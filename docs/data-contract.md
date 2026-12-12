# Contrato de dados — Fase 01 (cap. 20.6.2)

Fonte da verdade do schema: `db/schema.ts` (Drizzle, `pg-core`).
Migração gerada: `db/migrations/0000_*.sql` — **51 tabelas**, aditiva,
ainda não aplicada a nenhum banco real.

## Convenções

- PKs `uuid` geradas pelo banco; timestamps `timestamptz` em UTC.
- Toda tabela de domínio carrega `user_id`; alvos de FK composta usam
  `UNIQUE(user_id, id)` para impedir referência cruzada entre usuários.
- Dinheiro = `bigint` em **micro-USD** (1 USD = 1_000_000). Nunca float.
- `audit_events` e `cost_ledger` são **append-only** por contrato
  (nenhum caminho de código atualiza/apaga linhas deles).
- `oauth_credentials` guarda apenas `ciphertext` + `key_version`.

## Tabelas centrais da fundação

| Área | Tabelas |
|---|---|
| Identidade | `users` (UNIQUE issuer+sub), `sessions` (token_hash único), `auth_flows` (state_hash único), `user_settings` |
| Controle | `system_controls` (`dispatch_enabled` DEFAULT false, `control_epoch`), `execution_locks` |
| Conversa | `conversations` (índice parcial único: uma MAIN por usuário), `messages` (UNIQUE conversa+seq; UNIQUE user+client_message_id), `message_segments` |
| Trabalho | `projects`, `project_context_links`, `goals`, `commitments`, `tasks` (índice de fila status/available_at/priority/deadline/created_at), `plan_versions`, `steps`, `step_dependencies`, `task_events`, `checkpoints` |
| Execução durável | `operations` (UNIQUE user+correlation_key), `operation_attempts` (UNIQUE operação+tentativa), `tool_runs`, `outbox`, `inbox_receipts`, `reconciliation_receipts` |
| Aprovações | `approvals`, `approval_dispatches` (PK operação+tentativa) |
| Orçamento | `pricing_versions`, `budget_limits`, `budget_buckets` (UNIQUE user+scope+bucket_key), `budget_reservations`, `reservation_buckets`, `cost_ledger` (UNIQUE event_key) |
| Memória | `memories`, `memory_sources`, `context_summaries` |
| Rotinas | `routines`, `occurrences` |
| Artefatos | `artifacts`, `artifact_versions`, `uploads`, `upload_parts`, `delivery_receipts` |
| Plataforma | `audit_events`, `prompt_versions`, `personality_versions`, `skill_versions`, `eval_runs`, `api_idempotency` (PK user+route+request), `push_subscriptions` |

## Buckets de orçamento

Três restrições sobre o mesmo dinheiro: **DAILY** (chave = data
`YYYY-MM-DD` em America/New_York), **MONTHLY** (`YYYY-MM`) e **MISSION**
(chave = id da tarefa raiz — subtarefa nunca zera o teto). Uma reserva
segura o valor nos três buckets aplicáveis de uma vez, ou em nenhum
(rollback total), e fica vinculada às chaves originais até a conciliação.
