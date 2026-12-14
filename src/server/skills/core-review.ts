import { z } from "zod";
import { createSkillRegistry } from "./registry";
import { verifyArtifact } from "./local-checks";

// AION-specific outputs for the 23 non-essential core skills. Only independent
// evidence read back by the reviewer can satisfy a requirement. No skill body,
// proposed tool, downloaded program or permission is accepted as evidence.
export const requirements = {
  "automacao-de-monitoramento": ["observacao", "mudanca", "deduplicacao"],
  "self-healing-automation": ["diagnostico", "plano-reversivel", "rollback"],
  "find-skills": ["origem", "revisao-fixa", "licenca"],
  "knowledge-retrieval": ["escopo", "referencias", "versao"],
  "auditoria-de-entregavel": ["criterios", "artefato", "divergencias"],
  "revisor-implacavel": ["diff", "localizacao", "regressao"],
  "pesquisa-rapida": ["pergunta", "fonte-primaria", "data"],
  "pesquisa-profunda": ["fontes-independentes", "contradicoes", "limites"],
  "fonte-viva": ["citacao", "releitura", "data"],
  "source-verification-fact-checking": ["alegacao", "fonte-primaria", "veredito"],
  "data-analysis": ["dados", "metrica", "reproducao"],
  "dossie-de-decisao": ["alternativas", "criterios", "riscos"],
  "task-management": ["responsavel", "dependencias", "aceite"],
  "automacao-de-agenda": ["fuso", "conflitos", "previa"],
  "automacao-de-e-mail": ["destinatarios", "rascunho", "revisao"],
  "automacao-de-documentos": ["modelo", "campos", "lacunas"],
  "escrita-universal-v2": ["publico", "voz", "revisao"],
  "ai-image-direction-character-consistency": ["referencias", "direitos", "continuidade"],
  tdd: ["falha-inicial", "teste-aprovado", "regressao"],
  "contrato-anti-vagueza": ["objetivo", "restricoes", "aceite"],
  "adversario-interno": ["hipotese", "contraexemplo", "mitigacao"],
  "herdeiro-silencioso": ["estado", "evidencias", "pendencias"],
  "sandbox-de-execucao": ["isolamento", "limites", "descarte"],
} as const;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const spec = z.object({
  id: z.string().max(96), sourceSha256: digest,
  expected: z.record(z.string().max(64), digest),
}).strict();
const registry = createSkillRegistry();
export function checkCoreEvidence(input: unknown, readbacks: ReadonlyMap<string, Uint8Array>) {
  const { id, sourceSha256, expected } = spec.parse(input);
  const record = registry.get(id);
  if (!Object.hasOwn(requirements, id) || record?.source?.sha256 !== sourceSha256)
    throw Error("CORE_REVIEW_SCOPE");
  const keys: readonly string[] = requirements[id as keyof typeof requirements];
  if (Object.keys(expected).some(key => !keys.includes(key))) throw Error("UNEXPECTED_EVIDENCE");
  const missing = keys.filter(key => !expected[key] ||
    verifyArtifact(expected[key]!, readbacks.get(id + "/" + key) ?? null) !== "VERIFIED");
  return Object.freeze({ id, missing: Object.freeze(missing),
    status: missing.length ? "INCOMPLETE" : "BYTES_VERIFIED", executionEnabled: false });
}
