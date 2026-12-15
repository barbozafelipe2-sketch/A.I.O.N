# Fase 09 — briefing e revisão de restauração

O briefing determinístico calcula 8h em Nova York com a projeção civil da Fase 04,
respeita opt-in e janela de atraso explícita, e produz uma chave de deduplicação por
titular e dia local. Uma contagem não disponível fica desconhecida. Não chama o
modelo. A decisão pura não entrega; a composição no sweep autorizado persiste a
notificação in-app com chave de deduplicação. Ver `phase-09-briefing-delivery.md`.

A revisão de restauração verifica a identidade e o hash do manifesto inteiro,
a separação do projeto de destino, os hashes de banco e Blobs, e a cobertura do
diário até o ponto previsto de reconciliação. Efeitos pendentes bloqueiam o
resultado; mesmo sem pendências, o despacho fica desligado para revisão humana.
O manifesto importado não é uma fonte confiável da própria autorização. O
chamador precisa fornecer âncora e medições independentes, verificadas pelo
backend autenticado. O contrato não restaura dados nem autoriza reativação.

Nove testes locais sintéticos e TypeScript estrito verificam os três contratos.
Ainda falta comprovar o agendamento e a entrega em ambiente hospedado, coletar métricas do diário e produzir prova
de repouso por 24 horas, restauração simultânea de banco e objetos com efeitos
posteriores reais reconciliados, e a avaliação comportamental do modelo.

## Prévia de proatividade

O contrato F09-002 restringe a prévia ao chat do app, exige grant de titular,
destino e evento correspondentes, respeita janela silenciosa, deduplicação,
relevância e suborçamento, e não autoriza nem dispara entregas. O servidor terá
de validar novamente quando persistir resultado e reserva em transação. Não há
exceção implícita de urgência ou expansão para Gmail/Push.
