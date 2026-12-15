# Orçamento versionado por missão

A rota `/api/v1/budget/mission` lê e altera a política da missão raiz do proprietário. Um aumento exige o limite anterior exato, sua versão e o consentimento explícito do proprietário reautenticado. A transação bloqueia `system_controls` antes da tarefa, revalida a sessão persistida e grava o evento `MISSION_BUDGET_INCREASED`. O ajuste nunca supera o teto de configuração vigente. Fechar uma missão, perder a sessão ou alterar a política durante a revisão impede a operação; uma redução não pode cortar valores já gastos ou reservados.

## Caminho persistente do servidor

- `mission-policy.ts` cria revisão em `budget_limits` e ajusta apenas o teto do bucket da missão. Não escreve despesas, não libera reservas e não altera a fila ou a aprovação da ferramenta.
- `postgres-controls.ts` reserva em PostgreSQL nos buckets diário, mensal e da missão. A intenção de reserva registra a revisão efetiva. A autorização do despacho confere essa revisão e os limites vigentes.
- `durable-dispatch.ts` separa reserva e autorização de despacho: exige intenção no diário independente, valida estado/lease e consome a aprovação exata quando aplicável. Uma revisão de orçamento não cria aprovação de envio ou aumenta tetos de requisição, imagem ou Runner.
- Após despacho ambíguo, o fluxo preserva o valor como reservado/incerto até evidência de reconciliação e não reenvia por falta de resposta. O saldo pendente e seu custo efetivo podem continuar desconhecidos. O ajuste da política não reconcilia nem transforma uma recusa em uma autorização.
- `ledger.ts` inclui uma implementação em memória; ela não substitui `PostgresControls`, o diário ou a trilha real de auditoria. Esta nota descreve o caminho auditado no código, não uma verificação de ambiente hospedado.

Aumentar acima do teto configurado permanece bloqueado. Esse caso exige uma política adicional aprovada, não uma promoção automática de limites.
