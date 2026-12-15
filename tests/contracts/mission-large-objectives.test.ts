import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  missionStepInput,
  preparedTool,
} from "../../src/server/missions/mission-tool-contract.js";
import { freeMissionRequest as cognitiveFreeMissionRequest } from "../../src/server/missions/cognitive-mission.js";
import { OBJECTIVE_MAX_BYTES } from "../../src/server/missions/objective-text.js";

const src = (rel: string) => readFileSync(fileURLToPath(new URL("../../" + rel, import.meta.url)), "utf8");

const REQUEST_ID = "00000000-0000-4000-8000-000000000001";
const SESSION_ID = "00000000-0000-4000-8000-000000000002";
const OPERATION_ID = "00000000-0000-4000-8000-000000000003";

describe("large objective admission (AION-001)", () => {
  it("accepts objectives beyond the old 2,000-character cap on both intakes", () => {
    const objective = "Planejar o livro completo. ".repeat(200); // 5,600 chars
    expect(cognitiveFreeMissionRequest.safeParse({
      clientRequestId: REQUEST_ID, title: "Livro", objective, criteria: ["fiel"], approve: true,
    }).success).toBe(true);
    expect(cognitiveFreeMissionRequest.safeParse({
      clientRequestId: REQUEST_ID, projectId: "00000000-0000-4000-8000-000000000009",
      title: "Livro", objective, criteria: ["fiel"], approve: true,
    }).success).toBe(true);
    // The objective-missions intake shares the same objectiveText schema
    // (pinned by source below; its request schema is module-local).
  });
  it("refuses an objective past the shared byte ceiling", () => {
    expect(cognitiveFreeMissionRequest.safeParse({
      clientRequestId: REQUEST_ID, title: "Livro",
      objective: "a".repeat(OBJECTIVE_MAX_BYTES + 1), criteria: ["fiel"], approve: true,
    }).success).toBe(false);
  });
});

describe("reserved $objective fragment source", () => {
  const base = { instruction: "digest" };
  it("admits exactly the reserved objective key", () => {
    expect(missionStepInput.safeParse({
      ...base, contextFragments: [{ key: "$objective", offset: 0, bytes: 100 }],
    }).success).toBe(true);
    expect(missionStepInput.safeParse({
      ...base, contextFragments: [{ key: "work_a", offset: 0, bytes: 100 }],
    }).success).toBe(true);
    expect(missionStepInput.safeParse({
      ...base, contextFragments: [{ key: "$bogus", offset: 0, bytes: 100 }],
    }).success).toBe(false);
    expect(missionStepInput.safeParse({
      ...base, contextFragments: [{ key: "$objective2", offset: 0, bytes: 100 }],
    }).success).toBe(false);
  });
});

describe("prepared tool assembly manifest", () => {
  it("accepts the chapter-assembly evidence on a prepared artifact tool", () => {
    const parsed = preparedTool.safeParse({
      spec: { kind: "artifact", format: "docx", name: "livro.docx", instruction: "escrever" },
      operationId: OPERATION_ID,
      value: ["capítulo um", "capítulo dois"],
      assembly: {
        chapters: [
          { key: "draft_book_ch_1", sha256: "a".repeat(64), bytes: 10 },
          { key: "draft_book_ch_2", sha256: "b".repeat(64), bytes: 12 },
        ],
        consolidatedSha256: "c".repeat(64),
        consolidatedBytes: 42,
      },
      approval: { sessionId: SESSION_ID, expiresAt: 1, paramsHash: "d".repeat(64) },
    });
    expect(parsed.success).toBe(true);
  });
});

describe("source pins", () => {
  it("cognitive missions segment long objectives and replan chaptered drafts", () => {
    const cognitive = src("src/server/missions/cognitive-mission.ts");
    expect(cognitive).toContain("objseg_");
    expect(cognitive).toContain("MISSION_ARTIFACT_CHAPTERS_PLANNED");
    expect(cognitive).not.toContain("max(2000)");
  });
  it("objective missions share the same objective schema", () => {
    const objective = src("src/server/missions/objective-missions.ts");
    expect(objective).toContain("objectiveText");
    expect(objective).not.toContain("max(2000)");
  });
  it("AION-002: chat export stays bound to the active project scope", () => {
    // Delivered at HEAD by f1191d53 and pinned behaviorally by
    // tests/unit/chat-export-scope.test.ts; this pin keeps the scope
    // binding from silently regressing.
    const chatExport = src("src/server/artifacts/chat-export.ts");
    expect(chatExport).toContain("m.project_id IS NOT DISTINCT FROM $3::uuid");
    expect(chatExport).toContain("t.project_id IS NOT DISTINCT FROM $3::uuid");
  });
});
