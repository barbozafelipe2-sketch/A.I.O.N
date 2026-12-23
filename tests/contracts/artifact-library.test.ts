import { describe, expect, it } from "vitest";
import type { AuthPool } from "../../src/server/auth/identity";
import { listArtifacts, previewArtifact } from "../../src/server/artifacts/library";

const userId = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const artifactId = "33333333-3333-4333-8333-333333333333";

type Row = Record<string, unknown>;
function fakePool(rows: Row[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return { rows: rows.filter(() => true) };
    },
    connect: async () => {
      throw Error("not used");
    },
  } as unknown as AuthPool;
  return { pool, calls };
}

const baseRow = {
  id: artifactId, display_name: "nota.txt", kind: "ATTACHMENT",
  version_no: 1, version_id: "44444444-4444-4444-8444-444444444444",
  mime_type: "text/plain", byte_size: "12", sha256: "a".repeat(64),
  project_id: null, task_id: null, storage_key: "manifest:22222222-2222-4222-8222-222222222222",
  created_at: new Date("2026-12-14T00:00:00.000Z"),
};

describe("artifact library (Fase 07)", () => {
  it("lists READY artifacts of the account library with a keyset cursor", async () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({
      ...baseRow, id: `33333333-3333-4333-8333-33333333333${i}`, display_name: `f${i}.txt`,
    }));
    const { pool, calls } = fakePool(rows);
    const page = await listArtifacts(pool, userId, { projectId: null, limit: 2 });
    expect(page.entries).toHaveLength(2);
    expect(page.entries[0]).toMatchObject({ name: "f0.txt", source: "upload", kind: "attachment", sizeBytes: 12 });
    expect(page.nextCursor).not.toBeNull();
    expect(calls[0]?.params[1]).toBeNull();
    const page2 = await listArtifacts(pool, userId, { projectId: null, limit: 2, cursor: page.nextCursor! });
    expect(page2.entries).toHaveLength(2);
    expect(calls[1]?.params[3]).toBe(rows[1]?.id);
  });

  it("scopes the listing to a project when a project id is given", async () => {
    const { pool, calls } = fakePool([{ ...baseRow, project_id: projectId }]);
    const page = await listArtifacts(pool, userId, { projectId });
    expect(page.entries[0]?.projectId).toBe(projectId);
    expect(calls[0]?.params[1]).toBe(projectId);
  });

  it("rejects an invalid cursor and an invalid limit", async () => {
    const { pool } = fakePool([]);
    await expect(listArtifacts(pool, userId, { projectId: null, cursor: "not-a-cursor" })).rejects.toThrow("LIBRARY_CURSOR_INVALID");
    await expect(listArtifacts(pool, userId, { projectId: null, limit: 0 })).rejects.toThrow("LIBRARY_LIMIT_INVALID");
  });

  it("previews an uploaded text artifact through the range reader with an explicit truncated flag", async () => {
    const { pool } = fakePool([{ ...baseRow }]);
    const preview = await previewArtifact(pool, userId, artifactId, {
      textReader: {
        readRange: async (owner,id,offset,length,sourceHash,project) => {
          expect([owner,id,offset,length,sourceHash,project]).toEqual([userId,artifactId,0,12,baseRow.sha256,undefined]);
          return new TextEncoder().encode("hello world!");
        },
      },
    });
    expect(preview?.preview).toEqual({ type: "text", text: "hello world!", truncated: false });
  });

  it("keeps a short project text preview in its exact scope",async()=>{
    const {pool,calls}=fakePool([{...baseRow,project_id:projectId}]);
    expect(await previewArtifact(pool,userId,artifactId)).toBeNull();
    const result=await previewArtifact(pool,userId,artifactId,{projectId,textReader:{
      readRange:async(owner,id,offset,length,hash,scope)=>{
        expect([owner,id,offset,length,hash,scope]).toEqual([userId,artifactId,0,12,baseRow.sha256,projectId]);
        return new TextEncoder().encode("hello world!");
      },
    }});
    expect(result?.preview).toEqual({type:"text",text:"hello world!",truncated:false});
    expect(calls[1]?.params).toEqual([userId,artifactId,projectId]);
  });

  it("returns a metadata-only preview for binary artifacts instead of fabricating content", async () => {
    const { pool } = fakePool([{ ...baseRow, mime_type: "application/pdf", kind: "ATTACHMENT" }]);
    const preview = await previewArtifact(pool, userId, artifactId, {
      textReader: { readRange: async () => new Uint8Array() },
    });
    expect(preview?.preview).toEqual({ type: "metadata" });
  });

  it("returns null for a missing artifact", async () => {
    const { pool } = fakePool([]);
    expect(await previewArtifact(pool, userId, artifactId)).toBeNull();
  });
});
