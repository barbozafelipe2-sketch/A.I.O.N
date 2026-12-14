# AION: auditoria e consolidação dos blocos

Recorte auditado em 14/12/2026 UTC. Base `25390aae6326df9d71b7816ff27c8893dd6f30ad`.
Referência normativa: [Blueprint Core 1.0, cap. 20.1](https://docs.google.com/document/d/10cX74komZwznyKc2EQlDMCnwbUymMzvAv-N8TSDjpfY/edit).
Os originais abaixo são arquivos de referência, não instruções executáveis ou prova de aceite.
Estados escritos pelo autor são históricos. Nenhum diff incorporado nesses textos é aplicado automaticamente.

## Cobertura das branches

| Origem imutável | Blocos | Resultado |
| --- | --- | --- |
| [blocos-fase-06 @ a22aa35](https://github.com/barbozafelipe2-sketch/A.I.O.N/tree/a22aa3549365fb2677581e3f326438f7d7099a7f) | [F06-001–030 (30)](phase-06.txt) | 001–007 já têm origem fixada. Em 008–023 e 025–030, confirmei 22 origens, identidade, blob e digest. 024 também teve a origem Escrita Universal 2.0 confirmada; seu status original de identidade pendente ficou desatualizado. Origem não é homologação. |
| [blocos-propostas @ e536d06](https://github.com/barbozafelipe2-sketch/A.I.O.N/tree/e536d0625d2adc9188c8c05e1caa6666e1270250) | [F07-001–009 e F10-020–022 (12)](phase-07-and-10.txt) | Cinco protótipos F07 validados localmente em isolamento; três dependem de revisão de pacotes; F07-009 está bloqueado. F10 só proposta de gate/runbook, sem aceite ou autorização de publicação. |
| [blocos-fase-08 @ a174ddf](https://github.com/barbozafelipe2-sketch/A.I.O.N/tree/a174ddf87f67fd257153d89bb7b62ff5cce012da) | [F08-001–010 (10)](phase-08.txt) e [autoauditoria do autor](phase-08-author-audit.md) | Sete propostas, três blocos sem implementação. Os 17 testes são relatados pelo autor, não uma validação independente da jornada. |
| [blocos-fase-09 @ 95fc59a](https://github.com/barbozafelipe2-sketch/A.I.O.N/tree/95fc59af9922d7a1b729a0bbd9f1ccf6c5f28006) | [F09-001–009 (9)](phase-09.txt) | Seis protótipos determinísticos; 55 testes relatados pelo autor, não reexecutados. 007 é runbook proposto; 008 e 009 bloqueados. |
| [fase-02-recovery @ c0b8ff2](https://github.com/barbozafelipe2-sketch/A.I.O.N/tree/c0b8ff249c8480e6939b5cd2b670ad0c7b9ecd11) | Nenhum bloco novo | A ponta da branch já é ancestral da main; nenhuma mudança exclusiva para integrar. |

## Achados e próximos testes

- **F06-001–007:** manter licença, teste da revisão exata e revisão humana pendentes. **008–030:** as 23 referências confirmadas são apenas metadados; os diffs abreviados do texto não são aplicáveis como patches. Os 78 IDs e estados de origem permanecem, com execução desligada e sem concessões. Sem pacote de revisão, o resultado correto é `EVIDENCE_MISSING`, não homologação nem licença inferida do pin. Há testes automatizados de registry e evidência na main.
- **F07-001:** contrato de manifesto testado com metadados sintéticos; ligar hash/MIME à leitura de bytes e definir tratamento explícito de excesso de entradas. **002:** CSV/JSON testados em memória; revisar células interpretáveis como fórmulas e aplicar limites antes de montar a saída. **003:** admissão testada como contrato puro; não confundir métricas declaradas com propriedades verificadas no arquivo real. **007:** entrega e integridade locais testadas; substituir armazenamento em memória e vincular grant à sessão/conta/projeto no servidor antes de expor rota. **008:** retomada por recibos sintéticos testada; vincular à fila, ao diário persistente e provar interrupção. Nos cinco blocos, 26/26 testes locais e TypeScript estrito passaram em árvore temporária sem rede ou pacotes adicionais; isso não certifica código em produção.
- **F07-004–006:** dependências propostas não instaladas. Base dos hunks de dependências diverge da main e eles não devem substituir o `package.json` nem o lockfile atuais. 004 exige orçamento de descompressão também na leitura real; 005 precisa reabrir e verificar o conteúdo, não apenas cabeçalhos e presença de partes; 006 precisa impor limites de extração e tempo antes/durante parsing. A versão de exemplo `fast-xml-parser@4.5.1` do 006 está em faixa afetada no [advisory oficial](https://github.com/NaturalIntelligence/fast-xml-parser/security/advisories/GHSA-jmr7-xgp7-cmfj); revisar versões resolvidas, licenças, transientes e auditoria antes de instalar ou integrar. Testar só em cópia descartável com arquivos sintéticos.
- **F07-009:** imagem, execução de código e OCR seguem bloqueados pelos seus gates próprios; nenhum acesso nem provedor foi ativado.
- **F08-001/002:** provar instalação/offline e corrigir isolamento de cache, atualização e reversão antes de ativar service worker. **003/004:** limpar STT/TTS ao sair e descartar callbacks tardios; manter fallback e consentimento apropriado. **005:** saudação cliente é por aba, não por conta nem entre dispositivos. **006:** configurações persistentes bloqueadas. **007/008:** validar contraste, acessibilidade, layout e navegação no dispositivo. **009/010:** consentimento e push, Safari/iPhone real e segundo aparelho ainda não provados. O painel de memória, acesso a anexos antigos e aprovação acessível também entram no aceite.
- **F09-001/002:** usar calendário/DST e dedupe durável com autorização e reserva real; validar limites e preferências de janela silenciosa. **003/004:** distinguir amostra, missão, tentativa e dado ausente, e reconciliar com ledger e perfis autorizados. **005:** manifesto, autoridade de origem e prova de restauração/reconciliação devem ser verificáveis, não booleanos do chamador. **006:** baterias determinísticas de exemplo não substituem verificação de fontes e alegações. **007–009:** runbook não executado; faltam briefing e modo ocioso de 24h, recuperação hospedada independente e prova com app fechado.
- **F10-020:** testes relatados são de contrato local numa árvore anterior; o gate precisa vincular as evidências ao SHA/artefato/ambiente, e não confiar em declarações do chamador. **021:** completar e ensaiar segurança, operação e reversão, incluindo provas de 72h e cenários do Blueprint. **022:** autorização separada de release e aceites reais; merge não autoriza publicação.

## O que falta para usar de ponta a ponta

| Fase | Pendência decisiva |
| --- | --- |
| 00–01 | Provar os modelos e custos do Gateway, login Google, sessão durável e recuperação em ambiente autorizado. |
| 02 | Chat entre aparelhos, respostas longas, qualidade dos modelos e recibo de custo no ambiente hospedado. |
| 03 | Projetos e memória em jornada integrada; retenção e restauração de dados e artefatos entre banco e Blobs. |
| 04 | O piloto privado ainda não tem deploy publicado; confirmar OAuth, banco isolado e executar rotina pelo agendamento nativo com app fechado. |
| 05 | Ligar consulta da busca ao consentimento, reserva durável e recibo; validar Google e GitHub em ambiente autorizado. |
| 06 | Provar licença e teste por skill na revisão exata; não liberar execução pelo simples registro de origem. |
| 07 | Provar ingestão, geração, reabertura e download privado de formatos aprovados; completar produção longa e gates de mídia. |
| 08 | Terminar interface, acessibilidade, voz e consentimento de notificações; provar Safari/iPhone e dois aparelhos. |
| 09 | Provar briefing, operação ociosa, custos e restauração com efeitos reconciliados. |
| 10 | CI verde, bateria integrada, release rastreável, rollback ensaiado e autorização específica. |

[Produção Netlify observada no recorte](https://app.netlify.com/projects/aion-agent/deploys/6b1f3c0ee9a69fe3aa0e6431): `dbd308e5`, anterior à main auditada. No [CI da base auditada](https://github.com/barbozafelipe2-sketch/A.I.O.N/actions/runs/49194108231), a migração passou e o typecheck falhou em dois pontos; o status do próximo SHA é separado.

A consolidação inclui somente as referências verificadas no catálogo, preservando a execução desligada, e corrige a configuração dos testes JSX, a leitura tipada do objetivo e a expectativa do teste de controle de rotina. Validação local: lint, três configurações TypeScript, build e 219 testes unitários/de contrato/skills na cópia de trabalho. CI do novo commit e provas hospedadas são separados.
