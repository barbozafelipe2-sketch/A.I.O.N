import { describe, expect, it } from "vitest";
import {
  createSkillExecutionGate,
  type HomologationEvidence,
  type SkillUsageRecord,
} from "../../src/server/skills/execution";

const userId = "11111111-1111-4111-8111-111111111111";
const taskId = "22222222-2222-4222-8222-222222222222";
const fixedNow = new Date("2026-12-14T03:00:00.000Z");

function fixture(evidence: Readonly<Record<string, HomologationEvidence | null>>) {
  const records: SkillUsageRecord[] = [];
  const gate = createSkillExecutionGate({
    homologation: { homologationFor: async (skillId) => evidence[skillId] ?? null },
    usage: {
      recordUsage: async (record) => {
        records.push(record);
      },
    },
    now: () => fixedNow,
  });
  return { gate, records };
}

describe("skill execution gate (Fase 06 binding)", () => {
  it("denies every catalog skill without homologation evidence and records each denial", async () => {
    const { gate, records } = fixture({});
    const binding = await gate.bindTaskSkills({
      userId, taskId, trigger: "resume", requestedPermissions: ["tasks:read"],
    });
    expect(binding.authorized).toHaveLength(0);
    expect(binding.decisions.map((d) => d.skillId)).toEqual(["vigia", "ancora", "herdeiro-silencioso"]);
    expect(binding.decisions.every((d) => !d.authorized && d.denialReason === "NOT_HOMOLOGATED")).toBe(true);
    expect(records).toHaveLength(3);
    expect(records.every((r) => r.eventType === "SKILL_DENIED" && r.costMicrousd === 0 && r.taskId === taskId)).toBe(true);
    expect(records[0]?.occurredAt).toEqual(fixedNow);
  });

  it("records an explicit unknown skill as UNKNOWN_SKILL instead of dropping it", async () => {
    const { gate, records } = fixture({});
    const binding = await gate.bindTaskSkills({
      userId, taskId, trigger: "tasks", explicit: ["skill-que-nao-existe"], requestedPermissions: [],
    });
    const unknown = binding.decisions.find((d) => d.skillId === "skill-que-nao-existe");
    expect(unknown).toMatchObject({ authorized: false, denialReason: "UNKNOWN_SKILL" });
    expect(records.some((r) => r.skillId === "skill-que-nao-existe" && r.eventType === "SKILL_DENIED")).toBe(true);
  });

  it("denies a homologated skill when the task requests a permission that was not granted", async () => {
    const { gate } = fixture({
      vigia: { status: "APPROVED", approvalRef: "review-2026-12-13", grantedPermissions: ["tasks:read", "audit:write"] },
    });
    const binding = await gate.bindTaskSkills({
      userId, taskId, trigger: "resume", requestedPermissions: ["tasks:read", "files:write"],
    });
    const vigia = binding.decisions.find((d) => d.skillId === "vigia");
    expect(vigia).toMatchObject({ authorized: false, denialReason: "PERMISSION_NOT_GRANTED", approvalRef: "review-2026-12-13" });
    expect(binding.authorized).toHaveLength(0);
  });

  it("authorizes with minimal permissions only and attributes cost and utility to the record", async () => {
    const { gate, records } = fixture({
      vigia: { status: "APPROVED", approvalRef: "review-2026-12-13", grantedPermissions: ["tasks:read", "tasks:write", "audit:write"] },
    });
    const binding = await gate.bindTaskSkills({
      userId, taskId, trigger: "resume", requestedPermissions: ["tasks:read"], utility: 0.5, costMicrousd: 1250,
    });
    expect(binding.authorized).toHaveLength(1);
    expect(binding.authorized[0]?.record.id).toBe("vigia");
    // Minimal: the homologation granted three permissions; the task gets one.
    expect(binding.authorized[0]?.grantedPermissions).toEqual(["tasks:read"]);
    const record = records.find((r) => r.skillId === "vigia");
    expect(record).toMatchObject({
      eventType: "SKILL_AUTHORIZED", approvalRef: "review-2026-12-13",
      requestedPermissions: ["tasks:read"], grantedPermissions: ["tasks:read"],
      utility: 0.5, costMicrousd: 1250, denialReason: null,
    });
    // Denied candidates never carry cost.
    expect(records.filter((r) => r.eventType === "SKILL_DENIED").every((r) => r.costMicrousd === 0)).toBe(true);
  });

  it("rejects unknown permissions, invalid cost, invalid utility and non-uuid scope before recording", async () => {
    const { gate, records } = fixture({});
    await expect(gate.bindTaskSkills({
      userId, taskId, trigger: "resume",
      requestedPermissions: ["root:shell" as never],
    })).rejects.toThrow("SKILL_PERMISSION_UNKNOWN");
    await expect(gate.bindTaskSkills({
      userId, taskId, trigger: "resume", requestedPermissions: [], costMicrousd: -1,
    })).rejects.toThrow("SKILL_COST_INVALID");
    await expect(gate.bindTaskSkills({
      userId, taskId, trigger: "resume", requestedPermissions: [], utility: 2,
    })).rejects.toThrow("SKILL_UTILITY_INVALID");
    await expect(gate.bindTaskSkills({
      userId: "not-a-uuid", taskId, trigger: "resume", requestedPermissions: [],
    })).rejects.toThrow("SKILL_BINDING_SCOPE_INVALID");
    expect(records).toHaveLength(0);
  });
});
