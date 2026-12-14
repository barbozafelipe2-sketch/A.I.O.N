import { describe, expect, it } from "vitest";
import { missionTool, resolveRegisteredTool, toolSchemaVersion } from "../../src/server/queue/tool-registry.js";
import { planningCatalog, resolvePlanningPage } from "../../src/server/missions/planner-tools.js";
import { missionApprovalHash, missionToolHash } from "../../src/server/missions/mission-tool-runtime.js";
import type { MissionTool, PreparedTool } from "../../src/server/missions/mission-tool-contract.js";

const HASH = "a".repeat(64);
const generateSpec = {
  kind: "image", nameStem: "capa", prompt: "um farol ao entardecer", slot: "img-model", ceiling: 5000,
} as const;
const editSpec = { ...generateSpec, original: HASH } as const;

describe("mission image tool — edit variant (Fase 07, AION-003)", () => {
  it("accepts an edit spec carrying the original content hash", () => {
    const parsed = missionTool.parse(editSpec);
    expect(parsed).toEqual(editSpec);
    expect(
      resolveRegisteredTool({ toolId: "mission.image", schemaVersion: toolSchemaVersion, args: editSpec }, "MISSION_STEP"),
    ).toEqual({ id: "mission.image", risk: "EXTERNAL_WRITE" });
  });

  it("keeps the generation spec unchanged when no original is given", () => {
    expect(missionTool.parse(generateSpec)).toEqual(generateSpec);
  });

  it("rejects a malformed original hash and unknown fields", () => {
    expect(missionTool.safeParse({ ...generateSpec, original: "xyz" }).success).toBe(false);
    expect(missionTool.safeParse({ ...generateSpec, original: HASH.toUpperCase() }).success).toBe(false);
    expect(missionTool.safeParse({ ...editSpec, url: "https://example.invalid/x.png" }).success).toBe(false);
  });

  it("binds the original into both the tool hash and the owner approval hash", () => {
    const base: PreparedTool = { spec: generateSpec as MissionTool, operationId: "00000000-0000-4000-8000-000000000001" };
    const edit: PreparedTool = { spec: editSpec as MissionTool, operationId: base.operationId };
    expect(missionToolHash(edit)).not.toBe(missionToolHash(base));
    expect(missionApprovalHash(edit)).not.toBe(missionApprovalHash(base));
    // Same edit spec, same hashes: approval cannot drift between view and dispatch.
    expect(missionApprovalHash(edit)).toBe(missionApprovalHash({ ...edit }));
  });

  it("advertises edit vs generate capability to the planner without exposing the hash", () => {
    const catalog = planningCatalog([generateSpec as MissionTool, editSpec as MissionTool]);
    expect(catalog).toHaveLength(2);
    expect(catalog[0]).toMatchObject({ capability: "generate private image" });
    expect(catalog[1]).toMatchObject({ capability: "edit private image" });
    expect(JSON.stringify(catalog)).not.toContain(HASH);
  });

  it("resolves a planned edit step with the exact owner-supplied spec", () => {
    const page = resolvePlanningPage(
      [{ key: "work_tool_0", toolId: "mission.image", schemaVersion: toolSchemaVersion, dependsOn: [] }],
      [editSpec as MissionTool],
      "work_root",
      true,
    );
    expect(page).toHaveLength(1);
    expect(page?.[0]).toMatchObject({ kind: "TOOL", tool: editSpec });
  });
});
