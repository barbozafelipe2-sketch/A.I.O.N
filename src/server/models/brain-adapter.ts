import { z } from 'zod'

const identifier = z.string().min(1).max(160)
const shortText = z.string().min(1).max(2_000)
const details = z.string().min(1).max(16_000)
const criteria = z.array(shortText).min(1).max(32)
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export const CognitiveOutput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('RESPONSE'), text: details, complete: z.boolean() }).strict(),
  z.object({ kind: z.literal('PROPOSE_PLAN'), objective: shortText, criteria, nextSteps: criteria }).strict(),
  z.object({ kind: z.literal('REQUEST_TOOL'), toolId: identifier, schemaVersion: identifier,
    args: z.record(z.string(),z.unknown()), purpose: shortText, expectedEvidence: shortText }).strict(),
  z.object({ kind: z.literal('WAIT_USER'), question: shortText, reason: shortText }).strict(),
  z.object({ kind: z.literal('REPLAN'), reason: shortText, alternative: shortText }).strict(),
  z.object({ kind: z.literal('REPORT_PARTIAL'), deliverable: shortText, gaps: criteria }).strict(),
  z.object({ kind: z.literal('PROPOSE_COMPLETE'), evidence: criteria, criteria }).strict(),
])

const units = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
export const BrainUsage = z.object({
  input: units, cachedInput: units, output: units, reasoning: units,
}).strict()

export const BrainStepResult = z.object({
  operationId: identifier,
  providerRequestId: identifier.optional(),
  status: z.enum(['COMPLETE', 'PARTIAL', 'FAILED', 'UNCERTAIN']),
  proposals: z.array(CognitiveOutput).max(32),
  contentSegments: z.array(z.object({ text: details }).strict()).max(32),
  toolCalls: z.array(z.object({
    toolId: identifier, schemaVersion: identifier, args: z.record(z.string(),z.unknown()),
  }).strict()).max(16),
  finishReason: z.enum(['STOP', 'LENGTH', 'TOOL_PROPOSAL', 'ERROR', 'CANCELLED', 'UNKNOWN']).optional(),
  usage: BrainUsage.optional(),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
  error: z.object({ code: identifier.regex(/^[A-Z][A-Z0-9_]*$/), retryable: z.boolean() }).strict().optional(),
}).strict().superRefine((result, ctx) => {
  if (result.finishedAt && Date.parse(result.finishedAt) < Date.parse(result.startedAt)) {
    ctx.addIssue({ code: 'custom', path: ['finishedAt'], message: 'Timestamp precedes start' })
  }
})

export type BrainStepInput = Readonly<{
  modelSlotVersion: string
  operationId: string
  inputMessages: readonly Readonly<{ role: 'SYSTEM' | 'USER' | 'ASSISTANT' | 'TOOL'; text: string }>[]
  tools: readonly Readonly<{ toolId: string; schemaVersion: string; description?: string; schema: JsonValue }>[]
  responseMode?: 'CHAT_TEXT'
  effort?: string
  outputBudgetPerCall: number
  timeoutMs: number
  signal?: AbortSignal
}>

export type BrainStepOutput = z.infer<typeof BrainStepResult>
export interface BrainAdapter {
  getCapabilities(modelSlotVersion: string): Promise<Readonly<{ supportsCancellation: boolean; supportedEfforts: readonly string[] }>>
  estimateMaxCost(input: BrainStepInput): Promise<Readonly<{ currency: 'USD'; maximumMicros: number }> | undefined>
  validateRequest?(input: BrainStepInput): string | undefined
  generateStep(input: BrainStepInput): Promise<BrainStepOutput>
  cancel(operationId: string): Promise<'CANCELLED' | 'UNCONFIRMED' | 'UNSUPPORTED'>
  normalizeUsage(raw: unknown): z.infer<typeof BrainUsage> | undefined
}

// A validated proposal is still data, not authorization to perform an operation.
export function parseBrainStepResult(expectedOperationId: string, value: unknown): BrainStepOutput {
  const result = BrainStepResult.parse(value)
  if (result.operationId !== expectedOperationId) throw new Error('BRAIN_OPERATION_MISMATCH')
  return result
}
