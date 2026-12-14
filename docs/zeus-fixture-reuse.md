# Reuso seletivo de testes do Zeus

O A.I.O.N. mantém o Blueprint, a personalidade, a interface e os contratos próprios. O Zeus é referência para cenários de teste, não uma dependência em runtime.

| Cenário | Fonte no Zeus Proxy (b2e5574) | Adaptação no A.I.O.N. |
| --- | --- | --- |
| Fase 04: retomada após queda | [Pegasus, processo interrompido](https://github.com/barbozafelipe2-sketch/zeus-proxy/blob/b2e55749da2d13a1c51c2ae53a703a36c9d8682d/scripts/staging/pegasus-process-resume.test.mjs) | `tests/integration/routine-claim.test.ts`: encerra o processo de teste depois de confirmada a gravação, expira somente o lease sintético, retoma em outro processo com o mesmo ID e novo fence, confirma um resultado sem custo. |
| Integridade de artefato | [Download com verificação de integridade](https://github.com/barbozafelipe2-sketch/zeus-proxy/blob/b2e55749da2d13a1c51c2ae53a703a36c9d8682d/tests/file-download-integrity.test.mjs) | `tests/unit/private-object-integrity.test.ts`: verifica o objeto com a própria implementação do AION. Bytes trocados do mesmo tamanho retornam erro; outro titular não resolve a mesma referência no armazenamento. |

Os testes não ligam o scheduler hospedado, não ativam o worker e não usam contas reais. A fase 04 ainda precisa da prova operacional em ambiente privado hospedado, e o teste de integridade unitário não certifica downloads hospedados nem substitui os testes de autorização de projetos.

A busca pública com fontes, datas e evidência pertence à Fase 05. Reaproveitar seus cenários quando o adaptador nativo estiver disponível; não importar o executor de busca ou o provedor do Zeus. Não copiar Railway, C05, Composio, Live Talk, identidade visual, sessões ou roteamento de modelos.
