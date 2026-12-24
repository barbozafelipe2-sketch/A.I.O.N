import {z} from "zod";
const skillId=z.string().max(96).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const investigationSkillArgs=z.discriminatedUnion("action",[
  z.object({action:z.literal("list"),query:z.string().trim().min(1).max(120).optional(),offset:z.number().int().min(0).max(256).optional()}).strict(),
  z.object({action:z.literal("load"),skillId,document:z.enum(["guide","checklist","source"]).optional(),offset:z.number().int().min(0).max(131072).optional()}).strict(),
]);
export type InvestigationSkillArgs=z.infer<typeof investigationSkillArgs>;
