# A.I.O.N. · Auditoria 3/5 · 14 de dezembro de 2026

[Comparação completa](https://github.com/barbozafelipe2-sketch/A.I.O.N/compare/3f11c7eafbd02668cb6fefbe397a6826610d59fe...d50a6447232dfe9507afebb9e91a2a5813e28c59) · quatro commits, 16 caminhos. A base é o SHA examinado no relatório dos oito blocos. O intervalo inclui o próprio relatório e suas correções. Revisão estática dirigida às alterações e dependências imediatas. Sem execução, consulta a segredos, confirmação de flags hospedadas ou publicação.

## Decisão

Não aprovar publicação integral. Pode-se preparar homologação isolada mantendo geração paga de imagens, entrega externa e Runner autônomo desligados. O estado efetivo em produção não foi aferido.

## Achados por prioridade

1. **Alta · custo de imagem sem reserva.** Em netlify/functions/artifacts.ts, POST /api/v1/artifacts/jobs valida sessão, CSRF e corpo. Em src/server/artifacts/capabilities.ts o pedido inclui operation e ceiling. Em capability-gate.ts authorizeOnce faz um INSERT em audit_events por operação. Em media/gateway-image.ts a autorização é delegada a esse gate. Não há cálculo do teto pelo servidor, reserva no orçamento canônico ou lançamento do valor efetivo nesse caminho. O hash em reconcile não mede gasto. A garantia de unicidade vale apenas para o mesmo identificador. Manter AION_IMAGE_HOMOLOGATED desligada. Exigir cotação vinculada, aprovação, reserva, diário e liquidação canônicos. Aceite: orçamento insuficiente deve impedir a chamada e uma interrupção após envio deve conservar uma única despesa em conciliação.
2. **Alta · autorização para saída de dados.** A rota de jobs não exige reautenticação recente nem consome aprovação canônica vinculada à entrega. O registro CAPABILITY_AUTHORIZED é criado durante o pedido. drive.ts confere proprietário, hash e destino. drive-http.ts valida pasta e relê a cópia. Esses controles não comprovam consentimento específico. Antes de habilitar AION_DRIVE_DELIVERY_HOMOLOGATED, exigir autorização expirável vinculada à sessão, operação, arquivo, hash e pasta. Validar rejeição de troca do destino e repetição após perda de resposta.
3. **Alta para continuidade · recuperação parcial.** scripts/private-recovery.mjs exporta onze tabelas e limita a cápsula a 16 MiB. Não inclui tarefas, planos, etapas, reservas, rotinas ou aprovações. Um arquivo pode referenciar uma tarefa ausente. As tabelas de quarentena guardam JSON por linha. O vínculo do diário com operações não reconcilia custos nem resolve intenções pendentes. Exigir mapa de dependências, projeção segura para esquema funcional com execução bloqueada e ensaio de restauração antes de prometer recuperação operacional.
4. **Média · corte e evidência de recuperação.** O congelamento externo depende do operador. Duas leituras e locks nas tabelas reduzem divergência, mas não congelam Blobs. O estágio inicial compara buffers locais. A gravação posterior relê linhas e objetos individualmente, sem comparar todo o inventário após o commit. Uma queda pode deixar objetos órfãos ou confirmação incerta. Exigir inventário independente pós-commit e tratamento explícito de órfãos em destino descartável.
5. **Média · retomada do piloto.** scripts/agent-runner-operator.mjs guarda a intenção local. recover depende de create.json válido. Se a resposta se perder antes da gravação, não há associação automática. Não repetir start com nova operação. O modo cost usa informação do operador e settled=false. A confirmação por hash não é autorização do AION. Manter o bloqueio autônomo. Aceite: simular perda da resposta, divergência de tarefa e custo sem comprovante.
6. **Média · recuperação de imagem.** O caminho de imagem devolve os bytes diretamente e conserva um hash no gate. Não há referência privada recuperável nessa rota se a resposta HTTP se perder. Persistir o resultado por operação antes da resposta e oferecer leitura autenticada sem repetir a geração.

## Controles preservados e limites

- web-push.ts restringe a revogação do registro ilegível ao vínculo observado. O teste de regressão está no repositório. Validar também rotação de chave e reinscrição concorrente.
- stamp-release.mjs executa o build e volta a conferir HEAD e alterações locais antes do selo. Isso não comprova o SHA servido pela Netlify.
- mission-tool-runtime.ts agora compara tipo do recibo e operação SQL com o plano antes da liquidação. Verificar também custo, reserva e documentação de resultado independente.
- O teste capability-dispatch.test.ts exercita composição e rejeições com adaptadores substituídos. Não comprova cobrança real, integração HTTP completa ou recuperação de um envio interrompido.
- A revisão não identificou ativação automática do Runner nem publicação por estes scripts. Nenhum dos cenários de aceite acima foi executado nesta auditoria.
