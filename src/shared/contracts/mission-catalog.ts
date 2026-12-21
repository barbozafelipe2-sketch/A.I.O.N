import {z} from "zod";
const id=z.string().uuid();
export const missionQueueBlockers=z.enum(["PAID_EXECUTOR","SHARED_QUEUE","CHAT_RECOVERY","ROUTINE_SWEEP"]);
export const missionRunnerBlockers=z.enum(["MISSION_QUEUE","MISSION_TOOLS","WORKER_TRANSPORT","RUNNER_SCOPE","RUNNER_PREFERENCE"]);
export const missionQueueLabels:Record<z.infer<typeof missionQueueBlockers>,string>={
  PAID_EXECUTOR:"Executor de missões não configurado",
  SHARED_QUEUE:"Fila de missões desativada",
  CHAT_RECOVERY:"Recuperação da fila desativada",
  ROUTINE_SWEEP:"Processamento em segundo plano desativado",
};
export const missionRunnerLabels:Record<z.infer<typeof missionRunnerBlockers>,string>={
  MISSION_QUEUE:"O Runner precisa que a fila de missões esteja disponível.",
  MISSION_TOOLS:"As ferramentas de missão estão desativadas.",
  WORKER_TRANSPORT:"O Runner ainda não está conectado a um executor com confirmação de resultado e custo.",
  RUNNER_SCOPE:"Falta configurar o repositório e as permissões do ambiente isolado.",
  RUNNER_PREFERENCE:"O Runner está desativado nas suas configurações.",
};
export const listSchema=z.object({canQueue:z.boolean(),recentReauth:z.boolean(),queueBlockers:z.array(missionQueueBlockers).optional(),runnerBlockers:z.array(missionRunnerBlockers).optional(),tools:z.object({artifact:z.boolean(),docs:z.boolean(),drive:z.boolean().optional(),sheets:z.boolean().optional(),gmail:z.boolean().optional(),calendar:z.boolean().optional(),github:z.boolean().optional(),image:z.object({slot:z.string(),ceiling:z.number().int().positive()}).nullish()}),
  runner:z.object({provider:z.literal("NETLIFY_AGENT_RUNNER"),agent:z.literal("CLAUDE_CODE"),state:z.literal("BLOCKED"),
    reason:z.enum(["RUNTIME_CONTRACT_NOT_VERIFIED","AUTONOMOUS_DISPATCH_PROHIBITED","NETLIFY_AGENT_RUNNER_UNAVAILABLE","RUNNER_PROVIDER_CAP_UNAVAILABLE"]),
    operatorLaunch:z.literal("EXPLICIT_PER_TASK").optional(),automatedObservation:z.literal("READ_ONLY_KNOWN_AUTHORIZED_RUN").optional(),supportedOperatorSurfaces:z.tuple([z.literal("NETLIFY_DASHBOARD"),z.literal("NETLIFY_CLI")])}).optional(),
  runnerInApp:z.object({repo:z.string(),models:z.array(z.string().min(1).max(100)).min(1).max(3).optional(),allowedFiles:z.array(z.string()).min(1).max(48),maxCeiling:z.number().int().nonnegative().safe().nullable(),initialReserve:z.number().int().positive().safe().optional()}).nullish(),
  items:z.array(z.object({id,title:z.string(),status:z.string()})).max(20)});
