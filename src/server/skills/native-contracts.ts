import {registeredToolDefinitions} from "../queue/tool-registry.js";
import {quarantine} from "./local-checks.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AuthSql } from "../auth/postgres.js";
import type { SkillPermission } from "./execution.js";
import { createSkillRegistry } from "./registry.js";

/**
 * Native executable contracts beyond Task Management (AION-004).
 *
 * Selection criterion (also recorded in docs/core-native-skill-runtime.md):
 * a catalog skill of the CORE group whose native function is deterministic
 * over A.I.O.N's own data or a pure function — no model call, no network,
 * no external effect; read-only, zero incremental cost; minimal permissions
 * inside the closed SKILL_PERMISSIONS vocabulary; bounded I/O expressible
 * as strict zod schemas.
 *
 * A contract here is a definition, never an authorization: the runtime in
 * native-contracts-runtime.ts still requires the owner's APPROVED
 * homologation row pinned to the catalog source before anything runs.
 * Handlers are implemented by AION, never read or copied from upstream
 * skill instructions.
 */
export type ContractTrigger =
  | "budgetStatus" | "routineStatus" | "contextAnchor" | "memoryRecall"
  | "executionProof" | "catalogSearch" | "secretScan" | "requestCheck"
  | "automationAudit" | "routineHistory" | "privateQuarantine" | "descriptiveStatistics";

export interface NativeContract {
  readonly skillId: string;
  readonly handlerVersion: string;
  readonly tool: string;
  readonly trigger: ContractTrigger;
  readonly permissions: readonly SkillPermission[];
  readonly inputSchema: z.ZodTypeAny;
  readonly outputSchema: z.ZodTypeAny;
  readonly run: (db: AuthSql, userId: string, input: unknown) => Promise<unknown>;
}

const emptyInput = z.object({}).strict();
const isoDate = z.string().datetime();
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const asIso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();
const asInt = (value: number | string): number => {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(n)) throw Error("NATIVE_CONTRACT_NUMBER_INVALID");
  return n;
};

// ---------------------------------------------------------------------------
// protecao-de-orcamento-e-quotas — net ledger position per window.
// ---------------------------------------------------------------------------

const budgetWindow = z.object({
  windowHours: z.union([z.literal(24), z.literal(168), z.literal(720)]),
  entries: z.number().int().nonnegative(),
  chargesMicrousd: z.number().int(),
  adjustmentsMicrousd: z.number().int(),
  refundsMicrousd: z.number().int(),
  netMicrousd: z.number().int(),
}).strict();
const budgetOutput = z.object({ windows: z.array(budgetWindow).length(3) }).strict();

type BudgetRow = {
  h24_entries: number; h24_charges: string; h24_adjustments: string; h24_refunds: string;
  d7_entries: number; d7_charges: string; d7_adjustments: string; d7_refunds: string;
  d30_entries: number; d30_charges: string; d30_adjustments: string; d30_refunds: string;
};

export async function readBudgetStatus(db: AuthSql, userId: string) {
  const { rows: [row] } = await db.query<BudgetRow>(`
    SELECT
      count(*) FILTER (WHERE occurred_at > clock_timestamp() - interval '24 hours')::int AS h24_entries,
      coalesce(sum(amount_microusd) FILTER (WHERE entry_type = 'CHARGE' AND occurred_at > clock_timestamp() - interval '24 hours'), 0)::bigint AS h24_charges,
      coalesce(sum(amount_microusd) FILTER (WHERE entry_type = 'ADJUSTMENT' AND occurred_at > clock_timestamp() - interval '24 hours'), 0)::bigint AS h24_adjustments,
      coalesce(sum(amount_microusd) FILTER (WHERE entry_type = 'REFUND' AND occurred_at > clock_timestamp() - interval '24 hours'), 0)::bigint AS h24_refunds,
      count(*) FILTER (WHERE occurred_at > clock_timestamp() - interval '7 days')::int AS d7_entries,
      coalesce(sum(amount_microusd) FILTER (WHERE entry_type = 'CHARGE' AND occurred_at > clock_timestamp() - interval '7 days'), 0)::bigint AS d7_charges,
      coalesce(sum(amount_microusd) FILTER (WHERE entry_type = 'ADJUSTMENT' AND occurred_at > clock_timestamp() - interval '7 days'), 0)::bigint AS d7_adjustments,
      coalesce(sum(amount_microusd) FILTER (WHERE entry_type = 'REFUND' AND occurred_at > clock_timestamp() - interval '7 days'), 0)::bigint AS d7_refunds,
      count(*) FILTER (WHERE occurred_at > clock_timestamp() - interval '30 days')::int AS d30_entries,
      coalesce(sum(amount_microusd) FILTER (WHERE entry_type = 'CHARGE' AND occurred_at > clock_timestamp() - interval '30 days'), 0)::bigint AS d30_charges,
      coalesce(sum(amount_microusd) FILTER (WHERE entry_type = 'ADJUSTMENT' AND occurred_at > clock_timestamp() - interval '30 days'), 0)::bigint AS d30_adjustments,
      coalesce(sum(amount_microusd) FILTER (WHERE entry_type = 'REFUND' AND occurred_at > clock_timestamp() - interval '30 days'), 0)::bigint AS d30_refunds
    FROM cost_ledger WHERE user_id = $1
  `, [userId]);
  if (!row) throw Error("NATIVE_CONTRACT_UNAVAILABLE");
  const build = (windowHours: 24 | 168 | 720, entries: number, charges: string, adjustments: string, refunds: string) => {
    const c = asInt(charges), a = asInt(adjustments), r = asInt(refunds);
    return { windowHours, entries, chargesMicrousd: c, adjustmentsMicrousd: a, refundsMicrousd: r, netMicrousd: c + a - r };
  };
  return budgetOutput.parse({ windows: [
    build(24, row.h24_entries, row.h24_charges, row.h24_adjustments, row.h24_refunds),
    build(168, row.d7_entries, row.d7_charges, row.d7_adjustments, row.d7_refunds),
    build(720, row.d30_entries, row.d30_charges, row.d30_adjustments, row.d30_refunds),
  ]});
}

// ---------------------------------------------------------------------------
// vigia — the owner's own routine roster, metadata only (no spec bodies).
// ---------------------------------------------------------------------------

const routineOutput = z.object({
  routines: z.array(z.object({
    id: z.string().uuid(),
    name: z.string(),
    enabled: z.boolean(),
    nextDueAt: isoDate.nullable(),
    scheduleVersion: z.number().int().positive(),
  }).strict()).max(20),
}).strict();

type RoutineRow = {
  id: string; name: string; enabled: boolean;
  next_due_at: Date | string | null; schedule_version: number;
};

export async function readRoutineStatus(db: AuthSql, userId: string, accountOnly = false) {
  const { rows } = await db.query<RoutineRow>(`
    SELECT id, name, enabled, next_due_at, schedule_version FROM routines
    WHERE user_id = $1 AND (NOT $2::boolean OR project_id IS NULL)
    ORDER BY next_due_at ASC NULLS LAST, created_at ASC, id ASC
    LIMIT 20
  `, [userId, accountOnly]);
  return routineOutput.parse({ routines: rows.map(r => ({
    id: r.id, name: r.name, enabled: r.enabled,
    nextDueAt: r.next_due_at === null ? null : asIso(r.next_due_at),
    scheduleVersion: r.schedule_version,
  }))});
}

// ---------------------------------------------------------------------------
// ancora — metadata of the newest valid context summary. The content is
// hashed in memory and never returned; only its digest and size anchor it.
// ---------------------------------------------------------------------------

const anchorOutput = z.object({
  anchor: z.object({
    summaryId: z.string().uuid(),
    conversationId: z.string().uuid(),
    projectId: z.string().uuid().nullable(),
    sourceSeqStart: z.number().int().nonnegative(),
    sourceSeqEnd: z.number().int().nonnegative(),
    contentSha256: sha256Hex,
    contentBytes: z.number().int().nonnegative(),
    createdAt: isoDate,
  }).strict().nullable(),
}).strict();

type AnchorRow = {
  id: string; conversation_id: string; project_id: string | null;
  source_seq_start: number; source_seq_end: number; content: string;
  created_at: Date | string;
};

export async function readContextAnchor(db: AuthSql, userId: string, conversationId?: string, projectId?: string) {
  if(projectId&&!conversationId)throw Error("SKILL_PROJECT_SCOPE");
  const { rows: [row] } = await db.query<AnchorRow>(`
    SELECT id, conversation_id, project_id, source_seq_start, source_seq_end, content, created_at
    FROM context_summaries
    WHERE user_id = $1 AND valid
      AND ($2::uuid IS NULL OR (conversation_id = $2 AND project_id IS NOT DISTINCT FROM $3::uuid))
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `, [userId, conversationId ?? null, projectId ?? null]);
  if (!row) return anchorOutput.parse({ anchor: null });
  const bytes = Buffer.from(row.content, "utf8");
  return anchorOutput.parse({ anchor: {
    summaryId: row.id,
    conversationId: row.conversation_id,
    projectId: row.project_id,
    sourceSeqStart: row.source_seq_start,
    sourceSeqEnd: row.source_seq_end,
    contentSha256: createHash("sha256").update(bytes).digest("hex"),
    contentBytes: bytes.length,
    createdAt: asIso(row.created_at),
  }});
}

// ---------------------------------------------------------------------------
// knowledge-retrieval — recall discipline mirrored from personal-memory.ts:
// only ACTIVE, confirmed, NORMAL, in-window memories with no live successor.
// Returns bounded excerpts, never full bodies beyond 280 characters.
// ---------------------------------------------------------------------------

const recallInput = z.object({
  query: z.string().min(1).max(120),
  limit: z.number().int().min(1).max(10).default(10),
}).strict();
const recallOutput = z.object({
  results: z.array(z.object({
    id: z.string().uuid(),
    category: z.string(),
    type: z.string(),
    excerpt: z.string().max(280),
    version: z.number().int().positive(),
    lastConfirmedAt: isoDate,
  }).strict()).max(10),
}).strict();

type RecallRow = {
  id: string; category: string; type: string; content: string;
  version: number; last_confirmed_at: Date | string;
};

export async function recallMemories(db: AuthSql, userId: string, input: z.infer<typeof recallInput>) {
  const pattern = "%" + input.query.replace(/[\\%_]/g, ch => "\\" + ch) + "%";
  const { rows } = await db.query<RecallRow>(`
    SELECT id, category, type, content, version, last_confirmed_at FROM memories
    WHERE user_id = $1 AND project_id IS NULL
      AND status = 'ACTIVE' AND sensitivity = 'NORMAL'
      AND last_confirmed_at IS NOT NULL AND last_confirmed_at<=clock_timestamp()
      AND valid_from <= clock_timestamp()
      AND (valid_until IS NULL OR valid_until > clock_timestamp())
      AND content ILIKE $2 ESCAPE '\\'
      AND category IN ('PERSONAL','EXPERIENCE')
      AND EXISTS (
        SELECT 1 FROM memory_sources src JOIN messages msg ON msg.user_id=src.user_id AND msg.id::text=src.source_id
        WHERE src.user_id=memories.user_id AND src.memory_id=memories.id AND src.source_type='MESSAGE'
          AND src.source_version=msg.version::text AND msg.project_id IS NULL AND msg.role='USER'
          AND msg.status IN ('RECEIVED','COMPLETE')
          AND NOT EXISTS (SELECT 1 FROM messages newer WHERE newer.user_id=msg.user_id AND newer.conversation_id=msg.conversation_id
            AND newer.project_id IS NULL AND newer.revision_of_id=msg.id)
          AND NOT EXISTS (SELECT 1 FROM memories blocked JOIN memory_sources prior
            ON prior.user_id=blocked.user_id AND prior.memory_id=blocked.id
            WHERE blocked.user_id=memories.user_id AND blocked.project_id IS NULL
              AND blocked.status IN ('DELETED','REVOKED') AND prior.source_type='MESSAGE' AND prior.source_id=src.source_id))
      AND NOT EXISTS (
        SELECT 1 FROM memories successor
        WHERE successor.user_id = memories.user_id
          AND successor.supersedes_id = memories.id
          AND successor.status IN ('ACTIVE', 'DELETED', 'REVOKED'))
    ORDER BY last_confirmed_at DESC, created_at DESC, id DESC
    LIMIT $3
  `, [userId, pattern, input.limit]);
  return recallOutput.parse({ results: rows.map(r => ({
    id: r.id, category: r.category, type: r.type,
    excerpt: (()=>{const at=r.content.toLowerCase().indexOf(input.query.toLowerCase());return r.content.slice(Math.max(0,at-80),Math.max(0,at-80)+280);})(),
    version: r.version,
    lastConfirmedAt: asIso(r.last_confirmed_at),
  }))});
}

// ---------------------------------------------------------------------------
// prova-de-execucao — a task's own audit trail, aggregated and sealed with
// a digest over the exact evidence returned.
// ---------------------------------------------------------------------------

const proofInput = z.object({ taskId: z.string().uuid() }).strict();
const proofOutput = z.object({
  found: z.boolean(),
  task: z.object({
    id: z.string().uuid(),
    kind: z.string().min(1).max(24),
    status: z.string().min(1).max(24),
    version: z.number().int().positive(),
    reasonCode: z.string().nullable(),
    updatedAt: isoDate,
  }).strict().nullable(),
  events: z.object({
    total: z.number().int().nonnegative(),
    byType: z.array(z.object({
      eventType: z.string(),
      count: z.number().int().nonnegative(),
    }).strict()),
    firstAt: isoDate.nullable(),
    lastAt: isoDate.nullable(),
  }).strict(),
  proofSha256: sha256Hex,
}).strict();

type ProofTaskRow = {
  id: string; kind: string; status: string; version: number;
  reason_code: string | null; updated_at: Date | string;
};
type ProofEventRow = {
  event_type: string; count: number;
  first_at: Date | string | null; last_at: Date | string | null;
};

export async function readExecutionProof(db: AuthSql, userId: string, input: z.infer<typeof proofInput>, accountOnly = false) {
  const { rows: [task] } = await db.query<ProofTaskRow>(`
    SELECT id, kind, status, version, reason_code, updated_at FROM tasks
    WHERE user_id = $1 AND id = $2 AND (NOT $3::boolean OR project_id IS NULL)
  `, [userId, input.taskId, accountOnly]);
  const { rows: eventRows } = !task && accountOnly ? {rows:[]} : await db.query<ProofEventRow>(`
    SELECT event_type, count(*)::int AS count,
           min(occurred_at) AS first_at, max(occurred_at) AS last_at
    FROM audit_events
    WHERE user_id = $1 AND correlation_id = $2
      AND (NOT $3::boolean OR EXISTS (SELECT 1 FROM tasks
        WHERE user_id = $1 AND id = $2::uuid AND project_id IS NULL))
    GROUP BY event_type ORDER BY event_type ASC
  `, [userId, input.taskId, accountOnly]);
  const byType = eventRows.map(r => ({ eventType: r.event_type, count: r.count }));
  const firsts = eventRows.map(r => r.first_at).filter((v): v is Date | string => v !== null)
    .map(v => new Date(v)).sort((a, b) => a.getTime() - b.getTime());
  const lasts = eventRows.map(r => r.last_at).filter((v): v is Date | string => v !== null)
    .map(v => new Date(v)).sort((a, b) => b.getTime() - a.getTime());
  const [firstAt] = firsts;
  const [lastAt] = lasts;
  const evidence = {
    found: Boolean(task),
    task: task ? {
      id: task.id, kind: task.kind, status: task.status, version: task.version,
      reasonCode: task.reason_code, updatedAt: asIso(task.updated_at),
    } : null,
    events: {
      total: byType.reduce((sum, r) => sum + r.count, 0),
      byType,
      firstAt: firstAt ? asIso(firstAt) : null,
      lastAt: lastAt ? asIso(lastAt) : null,
    },
  };
  const proofSha256 = createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
  return proofOutput.parse({ ...evidence, proofSha256 });
}

// ---------------------------------------------------------------------------
// find-skills — pure search over catalog metadata. Never returns skill
// content; the catalog itself stays a non-authorization surface.
// ---------------------------------------------------------------------------

const catalogInput = z.object({
  query: z.string().min(1).max(80),
  limit: z.number().int().min(1).max(20).default(10),
}).strict();
const catalogOutput = z.object({
  results: z.array(z.object({
    id: z.string(),
    title: z.string(),
    group: z.enum(["CORE", "SUPPLEMENT"]),
    essential: z.boolean(),
  }).strict()).max(20),
}).strict();

const registry = createSkillRegistry();
export function searchSkillCatalog(input: z.infer<typeof catalogInput>) {
  const needle = input.query.toLowerCase();
  const results = registry.list()
    .filter(r => r.id.toLowerCase().includes(needle) || r.title.toLowerCase().includes(needle))
    .slice(0, input.limit)
    .map(r => ({ id: r.id, title: r.title, group: r.group, essential: r.essential }));
  return catalogOutput.parse({ results });
}

// ---------------------------------------------------------------------------
// guardiao-de-segredo — categorized pattern counts over owner-supplied
// text, extending scanLocal. The inspected material is never returned:
// only category names and counts leave this function.
// ---------------------------------------------------------------------------

const scanInput = z.object({ text: z.string().min(1).max(131072) }).strict();
const scanOutput = z.object({
  findings: z.array(z.object({
    category: z.enum(["PRIVATE_KEY", "GITHUB_TOKEN", "OPENAI_STYLE_KEY", "BEARER_TOKEN", "GENERIC_ASSIGNMENT"]),
    count: z.number().int().positive(),
  }).strict()),
  totalFindings: z.number().int().nonnegative(),
  exportAllowed: z.literal(false),
}).strict();

const SECRET_PATTERNS: readonly { category: z.infer<typeof scanOutput>["findings"][number]["category"]; pattern: RegExp }[] = [
  { category: "PRIVATE_KEY", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { category: "GITHUB_TOKEN", pattern: /gh[pousr]_[\w-]{12,}/g },
  { category: "OPENAI_STYLE_KEY", pattern: /sk-[\w-]{12,}/g },
  { category: "BEARER_TOKEN", pattern: /bearer\s+\S+/gi },
  { category: "GENERIC_ASSIGNMENT", pattern: /(?:api[_-]?key|password|secret|token)\s*["']?\s*[:=]\s*\S+/gi },
];

export function scanSecrets(input: z.infer<typeof scanInput>) {
  const findings: { category: (typeof SECRET_PATTERNS)[number]["category"]; count: number }[] = [];
  let totalFindings = 0;
  for (const { category, pattern } of SECRET_PATTERNS) {
    const count = input.text.match(pattern)?.length ?? 0;
    if (count > 0) { findings.push({ category, count }); totalFindings += count; }
  }
  return scanOutput.parse({ findings, totalFindings, exportAllowed: false });
}

// ---------------------------------------------------------------------------
// contrato-anti-vagueza — pure structural completeness check of a request:
// objective verb, deliverable, deadline and acceptance criteria, plus a
// fixed vague-term vocabulary. Terms reported are the vocabulary entries
// themselves, never excerpts beyond what the owner supplied as the request.
// ---------------------------------------------------------------------------

const requestInput = z.object({ request: z.string().min(1).max(4000) }).strict();
const ASPECTS = ["OBJECTIVE", "DELIVERABLE", "DEADLINE", "CRITERIA"] as const;
const requestOutput = z.object({
  aspects: z.array(z.object({
    aspect: z.enum(ASPECTS),
    present: z.boolean(),
  }).strict()).length(4),
  missing: z.array(z.enum(ASPECTS)),
  vagueTerms: z.array(z.string()),
  complete: z.boolean(),
}).strict();

const OBJECTIVE_VERBS = /\b(criar|gerar|escrever|analisar|revisar|corrigir|implementar|buscar|listar|calcular|enviar|montar|preparar|produzir|entregar|create|generate|write|analyze|analyse|review|fix|implement|search|list|calculate|send|build|prepare|produce|deliver)\b/i;
const DELIVERABLE_NOUNS = /\b(relatório|relatorio|documento|arquivo|lista|planilha|apresentação|apresentacao|código|codigo|aplicativo|site|página|pagina|texto|resumo|plano|report|document|file|spreadsheet|presentation|code|app|page|summary|plan|deliverable)\b/i;
const DEADLINE_HINTS = /(\baté\b|\bhoje\b|\bamanhã\b|\bamanha\b|prazo|deadline|\bsegunda\b|\bterça\b|\bterca\b|\bquarta\b|\bquinta\b|\bsexta\b|\bsábado\b|\bsabado\b|\bdomingo\b|\bmonday\b|\btuesday\b|\bwednesday\b|\bthursday\b|\bfriday\b|\bsaturday\b|\bsunday\b|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(\/\d{2,4})?|\bdia\s+\d{1,2}\b|\bsemana\b|\bweek\b)/i;
const CRITERIA_HINTS = /\b(critério|criterio|critérios|aceite|sucesso|deve|precisa|requisito|verificar|verifique|teste|testar|pronto quando|acceptance|must|should|require|required|verify|checklist|done when)\b/i;
const VAGUE_TERMS: readonly string[] = [
  "depois a gente vê", "depois a gente ve", "as soon as possible", "isso aí", "isso ai",
  "sei lá", "sei la", "tanto faz", "dar um jeito", "qualquer coisa", "qualquer um",
  "rapidinho", "urgente", "melhorar", "otimizar", "arrumar", "negócio", "negocio",
  "treco", "coisa", "etc", "asap", "improve", "optimize", "stuff", "whatever", "whenever",
];

export function checkRequest(input: z.infer<typeof requestInput>) {
  const text = input.request;
  const present: Record<(typeof ASPECTS)[number], boolean> = {
    OBJECTIVE: OBJECTIVE_VERBS.test(text),
    DELIVERABLE: DELIVERABLE_NOUNS.test(text),
    DEADLINE: DEADLINE_HINTS.test(text),
    CRITERIA: CRITERIA_HINTS.test(text),
  };
  const lower = text.toLowerCase();
  const vagueTerms = VAGUE_TERMS.filter(term =>
    term.includes(" ") ? lower.includes(term) : new RegExp(`\\b${term}\\b`).test(lower));
  const aspects = ASPECTS.map(aspect => ({ aspect, present: present[aspect] }));
  const missing = ASPECTS.filter(aspect => !present[aspect]);
  return requestOutput.parse({ aspects, missing, vagueTerms, complete: missing.length === 0 });
}

// ---------------------------------------------------------------------------
// The eight contracts. Definitions only — execution goes through the gate.
// ---------------------------------------------------------------------------

// Bounded AION-owned adapters. Never load or execute upstream skill bodies.
const automationInput=z.object({toolId:z.string().min(1).max(120)}).strict();
const automationOutput=z.object({registered:z.boolean(),risk:z.string().nullable(),channel:z.string().nullable(),
  disposition:z.enum(["UNKNOWN_TOOL","READ_ONLY","INTERNAL_REVIEW","EXPLICIT_APPROVAL_REQUIRED"]),executed:z.literal(false)}).strict();
export function inspectRegisteredAutomation(input:z.infer<typeof automationInput>){
  const tool=registeredToolDefinitions().find(x=>x.id===input.toolId);
  return automationOutput.parse({registered:!!tool,risk:tool?.risk??null,channel:tool?.channel??null,
    disposition:!tool?"UNKNOWN_TOOL":tool.risk==="READ_ONLY"?"READ_ONLY":tool.risk==="INTERNAL_REVERSIBLE"?"INTERNAL_REVIEW":"EXPLICIT_APPROVAL_REQUIRED",
    executed:false});
}

const monitorInput=z.object({routineId:z.string().uuid()}).strict();
const monitorOutput=z.object({found:z.boolean(),routineId:z.string().uuid(),enabled:z.boolean().nullable(),
  occurrences:z.array(z.object({id:z.string().uuid(),scheduledFor:isoDate,status:z.string(),scheduleVersion:z.number().int().positive(),
    taskStatus:z.string().nullable()}).strict()).max(20),scope:z.literal("OWNED_ROUTINE_HISTORY_ONLY")}).strict();
export async function inspectRoutineHistory(db:AuthSql,userId:string,input:z.infer<typeof monitorInput>){
  const {rows:[routine]}=await db.query<{enabled:boolean}>(`SELECT r.enabled FROM routines r
    WHERE r.user_id=$1 AND r.id=$2 AND (r.project_id IS NULL OR EXISTS(
      SELECT 1 FROM projects p WHERE p.user_id=r.user_id AND p.id=r.project_id AND p.status='ACTIVE'))`,[userId,input.routineId]);
  const {rows}=routine?await db.query<{id:string;scheduled_for:Date|string;status:string;schedule_version:number;task_status:string|null}>(`
    SELECT o.id,o.scheduled_for,o.status,o.schedule_version,t.status AS task_status FROM occurrences o
    JOIN routines r ON r.id=o.routine_id AND r.user_id=o.user_id
    LEFT JOIN tasks t ON t.user_id=o.user_id AND t.id=o.task_id AND t.project_id IS NOT DISTINCT FROM r.project_id
    WHERE o.user_id=$1 AND o.routine_id=$2 AND (r.project_id IS NULL OR EXISTS(
      SELECT 1 FROM projects p WHERE p.user_id=r.user_id AND p.id=r.project_id AND p.status='ACTIVE'))
    ORDER BY o.scheduled_for DESC,o.id LIMIT 20`,[userId,input.routineId]):{rows:[]};
  return monitorOutput.parse({found:!!routine,routineId:input.routineId,enabled:routine?.enabled??null,scope:"OWNED_ROUTINE_HISTORY_ONLY",
    occurrences:rows.map(r=>({id:r.id,scheduledFor:asIso(r.scheduled_for),status:r.status,scheduleVersion:r.schedule_version,taskStatus:r.task_status}))});
}

const quarantineInput=z.object({content:z.string().min(1).max(131072)}).strict();
const quarantineOutput=z.object({kind:z.literal("UNTRUSTED_DATA"),bytes:z.number().int().positive(),tools:z.array(z.never()).length(0),
  grants:z.array(z.never()).length(0)}).strict();
export function quarantinePrivateInput(input:z.infer<typeof quarantineInput>){
  const data=quarantine(input);
  // No input, input hash or inferred instruction is returned or persisted.
  return quarantineOutput.parse({kind:data.kind,bytes:data.bytes,tools:[],grants:[]});
}

const analysisInput=z.object({values:z.array(z.number().finite().min(-1e100).max(1e100)).min(1).max(128)}).strict();
const analysisOutput=z.object({count:z.number().int().positive(),min:z.number().finite(),max:z.number().finite(),
  mean:z.number().finite(),median:z.number().finite(),populationStdDev:z.number().finite(),
  scope:z.literal("DESCRIPTIVE_STATISTICS_ONLY")}).strict();
export function calculateDescriptiveStatistics(input:z.infer<typeof analysisInput>){
  const values=[...input.values].sort((a,b)=>a-b),n=values.length;
  const mean=values.reduce((sum,x)=>sum+x/n,0);
  const median=n%2?values[(n-1)/2]!:(values[n/2-1]!/2+values[n/2]!/2);
  const variance=values.reduce((sum,x)=>sum+(x-mean)**2/n,0);
  return analysisOutput.parse({count:n,min:values[0]!,max:values[n-1]!,mean,median,
    populationStdDev:Math.sqrt(variance),scope:"DESCRIPTIVE_STATISTICS_ONLY"});
}

const contractList: NativeContract[] = [
  {skillId:"automatizador-seguro",handlerVersion:"aion.native.automation-audit.v1",tool:"aion_skill_automation_audit",
    trigger:"automationAudit",permissions:["context:read"],inputSchema:automationInput,outputSchema:automationOutput,
    run:async(_db,_user,input)=>inspectRegisteredAutomation(automationInput.parse(input))},
  {skillId:"automacao-de-monitoramento",handlerVersion:"aion.native.routine-history.v1",tool:"aion_skill_routine_history",
    trigger:"routineHistory",permissions:["tasks:read"],inputSchema:monitorInput,outputSchema:monitorOutput,
    run:async(db,user,input)=>inspectRoutineHistory(db,user,monitorInput.parse(input))},
  {skillId:"prompt-injection-defense",handlerVersion:"aion.native.private-quarantine.v1",tool:"aion_skill_private_quarantine",
    trigger:"privateQuarantine",permissions:["context:read"],inputSchema:quarantineInput,outputSchema:quarantineOutput,
    run:async(_db,_user,input)=>quarantinePrivateInput(quarantineInput.parse(input))},
  {skillId:"data-analysis",handlerVersion:"aion.native.descriptive-statistics.v1",tool:"aion_skill_descriptive_statistics",
    trigger:"descriptiveStatistics",permissions:["context:read"],inputSchema:analysisInput,outputSchema:analysisOutput,
    run:async(_db,_user,input)=>calculateDescriptiveStatistics(analysisInput.parse(input))},

  {
    skillId: "protecao-de-orcamento-e-quotas",
    handlerVersion: "aion.native.budget-status.v1",
    tool: "aion_skill_budget_status",
    trigger: "budgetStatus",
    permissions: ["budget:read"],
    inputSchema: emptyInput,
    outputSchema: budgetOutput,
    run: async (db, userId, _input) => readBudgetStatus(db, userId),
  },
  {
    skillId: "vigia",
    handlerVersion: "aion.native.routine-status.v1",
    tool: "aion_skill_routine_status",
    trigger: "routineStatus",
    permissions: ["tasks:read"],
    inputSchema: emptyInput,
    outputSchema: routineOutput,
    run: async (db, userId, _input) => readRoutineStatus(db, userId),
  },
  {
    skillId: "ancora",
    handlerVersion: "aion.native.context-anchor.v1",
    tool: "aion_skill_context_anchor",
    trigger: "contextAnchor",
    permissions: ["context:read"],
    inputSchema: emptyInput,
    outputSchema: anchorOutput,
    run: async (db, userId, _input) => readContextAnchor(db, userId),
  },
  {
    skillId: "knowledge-retrieval",
    handlerVersion: "aion.native.memory-recall.v1",
    tool: "aion_skill_memory_recall",
    trigger: "memoryRecall",
    permissions: ["context:read"],
    inputSchema: recallInput,
    outputSchema: recallOutput,
    run: async (db, userId, input) => recallMemories(db, userId, recallInput.parse(input)),
  },
  {
    skillId: "prova-de-execucao",
    handlerVersion: "aion.native.execution-proof.v1",
    tool: "aion_skill_execution_proof",
    trigger: "executionProof",
    permissions: ["tasks:read"],
    inputSchema: proofInput,
    outputSchema: proofOutput,
    run: async (db, userId, input) => readExecutionProof(db, userId, proofInput.parse(input)),
  },
  {
    skillId: "find-skills",
    handlerVersion: "aion.native.catalog-search.v1",
    tool: "aion_skill_catalog_search",
    trigger: "catalogSearch",
    permissions: ["context:read"],
    inputSchema: catalogInput,
    outputSchema: catalogOutput,
    run: async (_db, _userId, input) => searchSkillCatalog(catalogInput.parse(input)),
  },
  {
    skillId: "guardiao-de-segredo",
    handlerVersion: "aion.native.secret-scan.v1",
    tool: "aion_skill_secret_scan",
    trigger: "secretScan",
    permissions: ["context:read"],
    inputSchema: scanInput,
    outputSchema: scanOutput,
    run: async (_db, _userId, input) => scanSecrets(scanInput.parse(input)),
  },
  {
    skillId: "contrato-anti-vagueza",
    handlerVersion: "aion.native.request-check.v1",
    tool: "aion_skill_request_check",
    trigger: "requestCheck",
    permissions: ["context:read"],
    inputSchema: requestInput,
    outputSchema: requestOutput,
    run: async (_db, _userId, input) => checkRequest(requestInput.parse(input)),
  },
];
export const nativeContracts: readonly NativeContract[] = Object.freeze(contractList);

export const nativeContractIds: readonly string[] = Object.freeze(nativeContracts.map(c => c.skillId));
export function getNativeContract(skillId: string): NativeContract | undefined {
  return nativeContracts.find(c => c.skillId === skillId);
}
