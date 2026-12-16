import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { freeMissionRequest } from "../../src/server/missions/cognitive-mission.js";

// AION-003 (Bloco 2/7): missions are no longer second-class inside projects.
// These contracts pin the unification points across the executors: admission
// accepts a project binding, dispatch/outbox/executor gates admit project
// missions and their children under the same ACTIVE-project discipline as
// project chat, and the tool runtime fails closed for the one effect the
// artifact pipeline cannot yet deliver into a project. Runtime behavior
// against Postgres is covered by the CI integration harness, not here.
const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

const PROJECT_UUID = "00000000-0000-4000-8000-0000000000aa";
const baseRequest = {
  clientRequestId: "00000000-0000-4000-8000-000000000001",
  title: "Project mission",
  objective: "Summarize the project files",
  criteria: ["covers every file"],
  approve: true as const,
};

describe("cognitive mission admission", () => {
  it("accepts an optional project binding and still accepts main missions", () => {
    expect(freeMissionRequest.parse({ ...baseRequest, projectId: PROJECT_UUID }).projectId).toBe(PROJECT_UUID);
    expect(freeMissionRequest.parse(baseRequest).projectId).toBeUndefined();
  });
  it("rejects a malformed project binding instead of widening scope", () => {
    expect(() => freeMissionRequest.parse({ ...baseRequest, projectId: "not-a-uuid" })).toThrow();
    expect(() => freeMissionRequest.parse({ ...baseRequest, projectId: 42 })).toThrow();
  });
});

describe("project mission executor wiring", () => {
  const cognitive = read("../../src/server/missions/cognitive-mission.ts");
  it("advances project missions and matches child evidence to the mission project", () => {
    expect(cognitive).not.toContain("status='QUEUED' AND project_id IS NULL");
    expect(cognitive).toContain('from "./artifact-draft-source.js"');
    const source = read("../../src/server/missions/artifact-draft-source.ts");
    expect(source).toContain("t.project_id IS NOT DISTINCT FROM $5::uuid");
    expect(source).toContain("m.project_id IS NOT DISTINCT FROM $5::uuid");
    // Children inherit the mission project on both the message and the task,
    // so the deliverable lands in the project history.
    expect(cognitive).toContain("INSERT INTO messages(user_id,conversation_id,client_message_id,role,content_text,project_id,status,seq)");
    expect(cognitive).toContain("source_message_id,request_hash,project_id)");
    // Admission validates one owned ACTIVE project before inserting.
    expect(cognitive).toContain("FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE");
  });

  const dispatch = read("../../src/server/queue/core-dispatch.ts");
  it("core dispatch admits project missions under the project gate", () => {
    expect(dispatch).toContain("AND (t.kind='MISSION' OR (t.kind='CHAT'");
    expect(dispatch).toContain("p.status='ACTIVE'");
  });

  const outbox = read("../../src/server/queue/outbox.ts");
  const executor = read("../../src/server/queue/chat-executor.ts");
  it("wakes and claims children of project missions, bound to the parent project", () => {
    for (const source of [outbox, executor]) {
      expect(source).toContain("parent.project_id IS NOT DISTINCT FROM t.project_id");
      expect(source).toContain("COGNITIVE_MISSION_V1");
    }
  });

  const toolRuntime = read("../../src/server/missions/mission-tool-runtime.ts");
  it("tool runtime claims project missions and binds artifact production and proof to the project", () => {
    expect(toolRuntime).not.toContain("t.kind='MISSION' AND t.project_id IS NULL");
    expect(toolRuntime).not.toContain("MISSION_PROJECT_ARTIFACT_UNSUPPORTED");
    expect(toolRuntime).toContain("c.project_id??null");
    expect(toolRuntime).toContain("t.project_id IS NOT DISTINCT FROM a.project_id");
    expect(toolRuntime).toContain("readPrivate(pool,user,p.operationId,bound.project_id)");
  });

  const objective = read("../../src/server/missions/objective-missions.ts");
  it("objective mission admission stores a validated project binding", () => {
    expect(objective).toContain("projectId:z.string().uuid().optional()");
    expect(objective).toContain("conversation_id,project_id");
    expect(objective).toContain("FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE");
  });
});
