/** Native Gemini GenerateContent accounting. Never infer a billed total from missing evidence. */
export function normalizeGeminiGenerateContentUsage(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Readonly<Record<string, unknown>>;
  const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
  const input = count(value.promptTokenCount);
  const total = count(value.totalTokenCount);
  if (input === null || total === null) return undefined;
  const optionalCount = (key: string) => Object.hasOwn(value, key) ? count(value[key]) : 0;
  const candidates = optionalCount("candidatesTokenCount");
  const reasoning = optionalCount("thoughtsTokenCount");
  const cachedInput = optionalCount("cachedContentTokenCount");
  const providerToolInput = optionalCount("toolUsePromptTokenCount");
  // Provider-managed tools require their own pricing, consent and durable receipts.
  if (candidates === null || reasoning === null || cachedInput === null ||
      providerToolInput !== 0 || cachedInput > input) return undefined;
  const output = candidates + reasoning;
  if (!Number.isSafeInteger(output) || !Number.isSafeInteger(input + output) ||
      input + output !== total) return undefined;
  return {input,cachedInput,output,reasoning};
}

/** Compares observed usage to the preapproved envelope. Return no usable receipt
 * instead of clipping usage, reissuing, or treating a partial response as free. */
export function boundedGeminiGenerateContentUsage(raw: unknown, maxInput: number, maxOutput: number) {
  if (![maxInput,maxOutput].every(v=>Number.isSafeInteger(v)&&v>0)) return undefined;
  const usage=normalizeGeminiGenerateContentUsage(raw);
  return usage && usage.input<=maxInput && usage.output<=maxOutput ? usage : undefined;
}
