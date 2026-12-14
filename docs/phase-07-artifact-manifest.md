# Fase 07 — Manifesto de artefatos (F07-001)

Primeiro bloco incorporado como contrato local. A [auditoria das propostas](proposals/README.md) descreve os blocos seguintes e preserva o original.

- O manifesto V1 valida nome, tipo MIME declarado, tamanho, hash e referência da tarefa. Acima de 256 entradas, rejeita o envelope completo sem cortar o fim.
- Repetições idênticas são deduplicadas. Se um ID tiver conteúdo ou metadados diferentes, inclusive a tarefa de origem, o ID não é projetado para entrega.
- O verificador local compara bytes já lidos, tamanho, MIME observado separadamente pelo chamador e SHA-256. Ele não detecta MIME, autentica usuário, abre arquivo ou concede download.
- Um item projetado pelo manifesto é elegível apenas por metadados; o armazenamento e a entrega têm de verificar integridade e autorização novamente.

Verificação local: 10 testes de contrato e TypeScript estrito. Não houve instalação de pacotes, publicação, upload real ou download hospedado.

Próximo: geração nativa de CSV/JSON com limites de bytes aplicados durante a montagem, rejeição explícita de fórmulas em campos textuais de CSV e hash dos bytes finais. Dependências de ZIP/PDF/Office e leitura continuam fora da main; revisar versões e testar em cópia isolada antes de aprovar.
