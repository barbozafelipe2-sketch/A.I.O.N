import { pickSkillMetadata } from "./review-evidence";

// Trusted task kinds, never inferred from an external document. These are
// candidates for review, not executable handlers or changes to native controls.
const triggers = {
  resume: ["vigia", "ancora", "herdeiro-silencioso"],
  automate: ["automatizador-seguro", "contrato-anti-vagueza"],
  monitor: ["automacao-de-monitoramento", "vigia"],
  recover: ["self-healing-automation", "prova-de-execucao"],
  discover: ["find-skills"],
  recall: ["knowledge-retrieval", "ancora"],
  estimate: ["protecao-de-orcamento-e-quotas"],
  untrusted: ["prompt-injection-defense", "guardiao-de-segredo"],
  verify: ["prova-de-execucao", "auditoria-de-entregavel", "revisor-implacavel"],
  quickResearch: ["pesquisa-rapida", "fonte-viva"],
  deepResearch: ["pesquisa-profunda", "source-verification-fact-checking", "fonte-viva"],
  analyze: ["data-analysis", "dossie-de-decisao", "adversario-interno"],
  tasks: ["task-management"],
  automationAudit: ["automatizador-seguro"],
  routineHistory: ["automacao-de-monitoramento"],
  privateQuarantine: ["prompt-injection-defense"],
  descriptiveStatistics: ["data-analysis"],
  budgetStatus: ["protecao-de-orcamento-e-quotas"],
  routineStatus: ["vigia"],
  contextAnchor: ["ancora"],
  memoryRecall: ["knowledge-retrieval"],
  executionProof: ["prova-de-execucao"],
  catalogSearch: ["find-skills"],
  secretScan: ["guardiao-de-segredo"],
  requestCheck: ["contrato-anti-vagueza"],
  calendar: ["automacao-de-agenda"],
  email: ["automacao-de-e-mail"],
  documents: ["automacao-de-documentos"],
  write: ["escrita-universal-v2"],
  image: ["ai-image-direction-character-consistency"],
  develop: ["tdd", "sandbox-de-execucao"],
} as const;

export function selectForReview(trigger: keyof typeof triggers, explicit: readonly string[] = []) {
  if (!Object.hasOwn(triggers, trigger)) throw Error("UNKNOWN_SKILL_TRIGGER");
  const ids = [...new Set([...triggers[trigger], ...explicit])];
  if (ids.includes("pesquisa-rapida") && ids.includes("pesquisa-profunda")) {
    throw Error("CONFLICTING_RESEARCH_DEPTH");
  }
  return pickSkillMetadata(ids);
}

// Collect anonymous review metrics without retaining task details or source
// content. A later caller must make a separate decision about any activation.
export async function measureSelection(
  trigger: keyof typeof triggers,
  review: ReturnType<typeof import("./source-review").createSourceReview>,
  relevant: ReadonlySet<string>,
) {
  const { records } = selectForReview(trigger);
  const ids = records.map(r => r.id);
  const result = await review(ids);
  const hits = ids.filter(id => relevant.has(id)).length;
  return Object.freeze({
    selected: ids.length, hits, misses: relevant.size - hits,
    irrelevant: ids.length - hits, reads: result.reads, bytesRead: result.bytesRead,
    modelCalls: 0, executionEnabled: false,
  });
}
