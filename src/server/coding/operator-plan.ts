import {z} from "zod";

const configSchema=z.object({
  project:z.string().uuid(),
  repo:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/)
    .refine(value=>![".",".."].includes(value.split("/")[1]!)&&!value.endsWith(".git")),
  model:z.string().max(100).regex(/^claude-[a-z0-9.-]*sonnet[a-z0-9.-]*$/),
});
export function readRunnerOperatorTarget(env:Record<string,string|undefined>=process.env){
  if(env.AION_RUNNER_OPERATOR_PLAN_ENABLED!=="1")return null;
  return configSchema.safeParse({project:env.AION_RUNNER_OPERATOR_PROJECT_ID,
    repo:env.AION_RUNNER_OPERATOR_REPO,model:env.AION_RUNNER_OPERATOR_MODEL}).data??null;
}
type Target=NonNullable<ReturnType<typeof readRunnerOperatorTarget>>;
const file=z.string().max(256).regex(/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/)
  .refine(value=>value.split("/").every(part=>part!=="."&&part!==".."&&part.toLowerCase()!==".git"));
const input=z.object({
  operation:z.string().uuid().toLowerCase(),
  branch:z.string().regex(/^aion-pilot\/[a-zA-Z0-9_-]{1,80}$/),
  baseSha:z.string().regex(/^[a-f0-9]{40}$/),
  files:z.array(file).min(1).max(48).refine(files=>new Set(files).size===files.length),
  prompt:z.string().trim().min(1).max(10000).refine(value=>!value.includes("\u0000")),
  referenceCredits:z.number().finite().positive(),
}).strict();
/** Creates an operator input, not a provider request or an approval. Keeping
 * the operation fixed on retry preserves the CLI's single-intent guard. */
export function prepareRunnerOperatorPlan(target:Target,raw:unknown){
  const parsed=input.safeParse(raw);
  if(!parsed.success)return null;
  const {operation,branch,baseSha,files,prompt,referenceCredits}=parsed.data;
  return {operation,project:target.project,branch,model:target.model,prompt,referenceCredits,
    evidence:{repo:target.repo,baseSha,files}};
}
