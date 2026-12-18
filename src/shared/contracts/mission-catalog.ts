import {z} from "zod";
const id=z.string().uuid();
export const listSchema=z.object({canQueue:z.boolean(),recentReauth:z.boolean(),tools:z.object({artifact:z.boolean(),docs:z.boolean(),gmail:z.boolean().optional(),calendar:z.boolean().optional(),github:z.boolean().optional(),image:z.object({slot:z.string(),ceiling:z.number().int().positive()}).nullish()}),
  runner:z.object({provider:z.literal("NETLIFY_AGENT_RUNNER"),agent:z.literal("CLAUDE_CODE"),state:z.literal("BLOCKED"),
    reason:z.enum(["RUNTIME_CONTRACT_NOT_VERIFIED","AUTONOMOUS_DISPATCH_PROHIBITED","NETLIFY_AGENT_RUNNER_UNAVAILABLE","RUNNER_PROVIDER_CAP_UNAVAILABLE"]),
    operatorLaunch:z.literal("EXPLICIT_PER_TASK").optional(),automatedObservation:z.literal("READ_ONLY_KNOWN_AUTHORIZED_RUN").optional(),supportedOperatorSurfaces:z.tuple([z.literal("NETLIFY_DASHBOARD"),z.literal("NETLIFY_CLI")])}).optional(),
  runnerInApp:z.object({repo:z.string(),allowedFiles:z.array(z.string()).min(1).max(48),maxCeiling:z.number().int().nonnegative().safe()}).nullish(),
  runnerOperator:z.object({repo:z.string(),model:z.string(),opusModel:z.literal("claude-opus-5-5").optional()}).nullish(),
  items:z.array(z.object({id,title:z.string(),status:z.string()})).max(20)});
