# Prévia privada de texto em PDF

A prévia é uma ação explícita do proprietário autenticado e requer CSRF. Usa PDF.js pelo worker existente, sem chamar modelo, alterar o PDF, persistir o texto extraído ou criar tarefa. Exige armazenamento privado homologado, a biblioteca F07 e `AION_PDF_TEXT_PREVIEW_ENABLED=1` em produção, desativada por padrão. Aceita PDF do chat principal já verificado por MIME e manifesto, valida o hash integral na leitura, confirma acesso e versão novamente antes de responder e não guarda a resposta em cache. Limite 2 MiB de entrada e 12.000 bytes de texto útil, sem truncamento. Não inclui OCR, interpretação de imagens ou acesso a arquivos de projetos.

Aceite pendente: pacote da função no Netlify, amostras PDF normais, digitalizadas, protegidas e fora dos limites, resposta sem cache, Safari físico, acesso negado a outra conta e versão removida durante a leitura. Não habilitar em ambiente hospedado sem evidência e autorização.
