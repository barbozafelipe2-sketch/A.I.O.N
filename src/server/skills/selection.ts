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
