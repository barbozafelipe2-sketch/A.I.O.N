# Fase 07 — Manifesto de artefatos (F07-001)

Primeiro bloco incorporado como contrato local. A [auditoria das propostas](proposals/README.md) descreve os blocos seguintes e preserva o original.

- O manifesto V1 valida nome, tipo MIME declarado, tamanho, hash e referência da tarefa. Acima de 256 entradas, rejeita o envelope completo sem cortar o fim.
- Repetições idênticas são deduplicadas. Se um ID tiver conteúdo ou metadados diferentes, inclusive a tarefa de origem, o ID não é projetado para entrega.
- O verificador local compara bytes já lidos, tamanho, MIME observado separadamente pelo chamador e SHA-256. Ele não detecta MIME, autentica usuário, abre arquivo ou concede download.
- Um item projetado pelo manifesto é elegível apenas por metadados; o armazenamento e a entrega têm de verificar integridade e autorização novamente.

Verificação local: 10 testes de contrato e TypeScript estrito. Não houve instalação de pacotes, publicação, upload real ou download hospedado.

Dependências de ZIP/PDF/Office e leitura continuam fora da main; revisar versões e testar em cópia isolada antes de aprovar.

## F07-002 — geração local de CSV e JSON

Fixtures geraram CSV com CRLF e JSON determinístico em memória, com tamanho e SHA-256 calculados sobre os bytes UTF-8 finais. A saída tem teto durante a montagem. Campos textuais que seriam interpretados como fórmula são rejeitados; dados numéricos permanecem numéricos. JSON não executa getters ou conversões customizadas e rejeita estruturas fora dos limites sem devolver arquivo parcial. Sem dependências novas, upload, download ou deploy.

## F07-008 — planejamento local de produção em etapas

O planejador retoma somente o prefixo contíguo de recibos, vinculando produção, etapa, entrada e saída anterior. Duplicatas idênticas não são contadas duas vezes e uma divergência no prefixo confirmado bloqueia o próximo passo. Trata recibos de outras produções ou de entradas antigas como não aplicáveis. O servidor que integrar deve passar somente recibos persistidos e autorizados: o contrato local não autentica, não aciona fila e não prova retomada hospedada.

## Em aberto

F07-003 e 007: conectar admissão real e entrega privada ao armazenamento, com detecção de MIME, limites de processamento e autorização. F07-004–006: versões e testes autorizados dos pacotes de ZIP/PDF/Office e leitura. F07-009: mídia, execução isolada e OCR continuam sujeitos aos seus gates. A fila real ainda não consome o planejador F07-008.
