# Disponibilidade operacional sem flags duplicadas

- Runner: disponibilidade vem de um transporte ligado, escopo autorizado, isolamento declarado, credenciais temporárias, rede restrita e leitura de resultado e custo. O toggle do dono continua sendo a pausa operacional. O teto de provedor foi removido em bbba31d; reserva local não é garantia de teto remoto. O valor real só é conciliado quando há prova vinculada à operação.
- Chat: a admissão e o opt-in duplicado de despacho ficam disponíveis por padrão em produção; pausa explícita, sessão do titular, Gateway, modelos, preços, journal, transporte e controle da fila continuam sendo verificados.
- Documentos e missões: o ambiente de produção pode usar as rotas já implementadas sem o opt-in geral duplicado. Node 24, exclusão do piloto, a fila específica, autenticação, armazenamento privado e as permissões reais continuam aplicáveis. Upload ou execução em outro ambiente não se tornam disponíveis só por essa regra.
- Imagens de missão: a disponibilidade do recurso não exige seu próprio opt-in em produção, mas mantém a aprovação do modelo, configuração real de Gateway, preço e autorização referente à operação.
- Exportações agendadas e efeitos externos continuam sujeitos à fila e ao escopo que realmente os executam. As operações aceitas antes do patch preservam seus IDs, recibos, orçamento e regras de recuperação.

Isso não concilia uma execução antiga sem prova do provedor nem certifica um teste hospedado. Não perdoa um efeito incerto, não reenvia e não altera publicação automática da Netlify.
