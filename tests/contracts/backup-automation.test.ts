import { describe, expect, it } from "vitest";
import {
  blobsCapturePort,
  journalCapturePort,
  postgresCapturePort,
} from "../../src/server/operations/backup-capture.js";
import {
  BlobsManifestStore,
  type ManifestTextDriver,
} from "../../src/server/operations/backup-manifest-store.js";
import {
  applyRetention,
  backupSnapshotDue,
  DEFAULT_RETENTION_POLICY,
  planRetention,
} from "../../src/server/operations/backup-retention.js";
import { runBackupAutomation, snapshotIdFor } from "../../src/server/operations/backup-automation.js";
import { createBackupService, digestPostgresTables } from "../../src/server/operations/backup-service.js";
import { buildBackupManifest, type BackupManifest } from "../../src/server/operations/backup-manifest.js";
import { runRestoreVerification } from "../../src/server/operations/restore-verification.js";
import { readMissionMetrics } from "../../src/server/operations/metrics-reader.js";
import { opsLimitsFromEnv } from "../../src/server/operations/ops-alerts.js";

const HASH = (c: string) => c.repeat(64);

function memoryDriver(): ManifestTextDriver & { data: Map<string, string> } {
  const data = new Map<string, string>();
  const versions=new Map<string,string>();
  let next=0;
  return {
    data,
    get: async (k) => data.get(k) ?? null,
    versioned:async k=>data.has(k)?{value:data.get(k)!,etag:versions.get(k)!}:null,
    compareAndSet:async (k,v,etag)=>{
      if((versions.get(k)??null)!==etag)return false;
      data.set(k,v); versions.set(k,String(++next));return true;
    },
    delete: async (k) => {data.delete(k);versions.delete(k);},
    list: async (prefix) => [...data.keys()].filter((k) => k.startsWith(prefix)),
  };
}

function manifest(id: string, createdAt: number, hash = HASH("a")): BackupManifest {
  return buildBackupManifest(id, createdAt, [
    { store: "POSTGRES", ref: "postgres:public", hash, bytes: 10, capturedAt: createdAt },
    { store: "BLOBS", ref: "blobs:x", hash, bytes: 20, capturedAt: createdAt },
    { store: "JOURNAL", ref: "journal:x", hash, bytes: 30, capturedAt: createdAt },
  ]).manifest;
}

describe("capture ports", () => {
  it("postgres port digests live catalog facts canonically", async () => {
    const pool = {
      query: async () => ({
        rows: [
          { table: "tasks", size_bytes: "2048", row_count: "12" },
          { table: "users", size_bytes: 1024, row_count: 1 },
        ],
      }),
    };
    const captured = await postgresCapturePort(pool as never).capture();
    const expected = digestPostgresTables([
      { table: "users", sizeBytes: 1024, rowCount: 1 },
      { table: "tasks", sizeBytes: 2048, rowCount: 12 },
    ]);
    expect(captured).toEqual({ ref: "postgres:public", ...expected, tables: [
      { table: "tasks", sizeBytes: 2048, rowCount: 12 },
      { table: "users", sizeBytes: 1024, rowCount: 1 },
    ] });
  });

  it("journal port digest is independent of listing order", async () => {
    const entries = [
      { eventKey: "b", hash: HASH("b"), recordedAt: 2 },
      { eventKey: "a", hash: HASH("a"), recordedAt: 1 },
    ];
    const forward = await journalCapturePort({ listSince: async () => entries }).capture();
    const reversed = await journalCapturePort({ listSince: async () => [...entries].reverse() }).capture();
    expect(forward).toEqual(reversed);
    expect(forward.ref).toBe("journal:aion-operation-journal-v1");
  });

  it("blobs port binds the exact listing", async () => {
    const port = blobsCapturePort(async () => [{ key: "v1/u/o/1/" + HASH("c"), etag: "e1" }]);
    const captured = await port.capture();
    expect(captured.ref).toBe("blobs:aion-private-objects-v1");
    expect(captured.hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("durable manifest store", () => {
  it("round-trips put/get/latest/list and protects latest from removal", async () => {
    const store = new BlobsManifestStore(memoryDriver());
    await store.put("snap-1", manifest("snap-1", 100));
    await store.put("snap-2", manifest("snap-2", 200));
    expect((await store.latest())?.snapshotId).toBe("snap-2");
    expect((await store.get("snap-1"))?.createdAt).toBe(100);
    expect(await store.listSnapshots()).toEqual([
      { snapshotId: "snap-1", createdAt: 100 },
      { snapshotId: "snap-2", createdAt: 200 },
    ]);
    await expect(store.remove("snap-2")).rejects.toThrow("BACKUP_RETENTION_PROTECTED");
    await store.remove("snap-1");
    expect((await store.latest())?.snapshotId).toBe("snap-2");
  });

  it("never moves latest backward when a capture completes late",async()=>{
    const driver=memoryDriver();
    const a=new BlobsManifestStore(driver),b=new BlobsManifestStore(driver);
    await Promise.all([a.put("middle",manifest("middle",200)),b.put("newest",manifest("newest",300))]);
    await a.put("old",manifest("old",100));
    expect((await b.latest())?.snapshotId).toBe("newest");
    await expect(a.put("old",manifest("old",400))).rejects.toThrow("BACKUP_MANIFEST_ID_CONFLICT");
    await a.remove("middle");
    expect((await b.latest())?.snapshotId).toBe("newest");
  });

  it("recovers a latest read raced by retention of the previous snapshot",async()=>{
    const driver=memoryDriver();
    const original=driver.get;
    const store=new BlobsManifestStore(driver);
    let ready!:()=>void,release!:()=>void;
    const wait=new Promise<void>(r=>{ready=r;});
    const gate=new Promise<void>(r=>{release=r;});
    await store.put("old",manifest("old",100));
    let once=true;
    driver.get=async k=>{
      if(once&&k==="manifests/old.json"){once=false;ready();await gate;}
      return original(k);
    };
    const reading=store.latest();
    await wait;
    try{
      await store.put("new",manifest("new",200));
      await store.remove("old");
    }finally{release();}
    expect((await reading)?.snapshotId).toBe("new");
  });

  it("recovers a persisted manifest after interruption before pointer CAS",async()=>{
    const driver=memoryDriver(),store=new BlobsManifestStore(driver);
    await store.put("old",manifest("old",100));
    const cas=driver.compareAndSet;
    driver.compareAndSet=async(k,v,e)=>{
      if(k==="manifests/latest")throw Error("simulated process interruption");
      return cas(k,v,e);
    };
    await expect(store.put("orphan",manifest("orphan",200))).rejects.toThrow("simulated process interruption");
    driver.compareAndSet=cas;
    expect((await store.latest())?.snapshotId).toBe("old");
    expect((await store.get("orphan"))?.snapshotId).toBe("orphan");
    expect((await store.repairLatest())?.snapshotId).toBe("orphan");
    await expect(store.remove("orphan")).rejects.toThrow("BACKUP_RETENTION_PROTECTED");
  });
  it("does not paper over a dangling pointer with an older manifest",async()=>{
    const d=memoryDriver(),store=new BlobsManifestStore(d);
    await store.put("old",manifest("old",100));await store.put("new",manifest("new",200));
    d.data.delete("manifests/new.json");
    await expect(store.repairLatest()).rejects.toThrow("BACKUP_LATEST_POINTER_DANGLING");
  });
  it("refuses corrupt or misaddressed stored bytes", async () => {
    const driver = memoryDriver();
    const store = new BlobsManifestStore(driver);
    await store.put("snap-1", manifest("snap-1", 100));
    driver.data.set("manifests/snap-1.json", "{not json");
    await expect(store.get("snap-1")).rejects.toThrow("BACKUP_MANIFEST_STORE_CORRUPT");
  });
});

describe("retention policy", () => {
  const day = 24 * 60 * 60 * 1000;
  const now = 200 * day;
  const snaps = Array.from({ length: 12 }, (_, i) => ({
    snapshotId: "snap-" + String(i).padStart(2, "0"),
    createdAt: now - (11 - i) * 10 * day, // snap-00 oldest (110d), snap-11 newest (10d)
  }));

  it("keeps newest, young and the floor; purges only the old tail", () => {
    const plan = planRetention(snaps, DEFAULT_RETENTION_POLICY, now);
    // keepWithinMs=30d keeps snap-09 (30d? no: 20d) and snap-10/11; keepNewest=7 keeps snap-05..11.
    expect(plan.keep).toContain("snap-11");
    expect(plan.purge).toEqual(["snap-04", "snap-03", "snap-02", "snap-01", "snap-00"].sort().reverse());
    expect(plan.keep.length + plan.purge.length).toBe(12);
  });

  it("never purges below minKeep even when everything is old", () => {
    const plan = planRetention(snaps.slice(0, 3), { keepNewest: 0, keepWithinMs: 0, minKeep: 3 }, now);
    expect(plan.purge).toEqual([]);
  });

  it("applyRetention is a dry run unless purge is explicitly enabled", async () => {
    const store = new BlobsManifestStore(memoryDriver());
    for (const s of snaps) await store.put(s.snapshotId, manifest(s.snapshotId, s.createdAt));
    const dry = await applyRetention(store, DEFAULT_RETENTION_POLICY, { purgeEnabled: false, nowMs: now });
    expect(dry.dryRun).toBe(true);
    expect(dry.purged).toEqual([]);
    expect((await store.listSnapshots()).length).toBe(12);
    const wet = await applyRetention(store, DEFAULT_RETENTION_POLICY, { purgeEnabled: true, nowMs: now });
    expect(wet.dryRun).toBe(false);
    expect(wet.purged.length).toBe(wet.plan.purge.length);
    expect((await store.listSnapshots()).length).toBe(12 - wet.purged.length);
  });

  it("throttle: due only when no snapshot or the interval elapsed", () => {
    expect(backupSnapshotDue(null, now, day)).toBe(true);
    expect(backupSnapshotDue(now - day, now, day)).toBe(true);
    expect(backupSnapshotDue(now - day + 1, now, day)).toBe(false);
  });
});

describe("automation pass", () => {
  it("runs once, stores a sound manifest, then throttles", async () => {
    const catalog = new BlobsManifestStore(memoryDriver());
    const service = createBackupService(
      {
        postgres: { capture: async () => ({ ref: "postgres:public", hash: HASH("a"), bytes: 1 }) },
        blobs: { capture: async () => ({ ref: "blobs:x", hash: HASH("b"), bytes: 2 }) },
        journal: { capture: async () => ({ ref: "journal:x", hash: HASH("c"), bytes: 3 }) },
      },
      catalog,
    );
    const now = Date.parse("2026-12-14T12:00:00.000Z");
    const first = await runBackupAutomation({ service, catalog }, { nowMs: now });
    expect(first.ran).toBe(true);
    expect(first.snapshotId).toBe(snapshotIdFor(now));
    expect(first.backup?.stored).toBe(true);
    expect(first.retention?.dryRun).toBe(true);
    const second = await runBackupAutomation({ service, catalog }, { nowMs: now + 60_000 });
    expect(second).toEqual({ ran: false, reason: "NOT_DUE" });
  });
});

describe("restore verification harness", () => {
  const ports = (hash: string) => ({
    postgres: { capture: async () => ({ ref: "postgres:public", hash, bytes: 10 }) },
    blobs: { capture: async () => ({ ref: "blobs:x", hash, bytes: 20 }) },
    journal: { capture: async () => ({ ref: "journal:x", hash, bytes: 30 }) },
  });

  it("is sound when the isolated target matches the manifest exactly", async () => {
    const report = await runRestoreVerification(manifest("snap-1", 100), ports(HASH("a")), 0, 200);
    expect(report.sound).toBe(true);
    expect(report.verifiedStores).toEqual(["BLOBS", "JOURNAL", "POSTGRES"]);
    expect(report.plan.ready).toBe(true);
  });

  it("blocks only the drifted store and is not sound", async () => {
    const drifted = { ...ports(HASH("a")), blobs: { capture: async () => ({ ref: "blobs:x", hash: HASH("z"), bytes: 20 }) } };
    const report = await runRestoreVerification(manifest("snap-1", 100), drifted, 0, 200);
    expect(report.sound).toBe(false);
    expect(report.plan.blockedStores).toEqual(["BLOBS"]);
    expect(report.reconciliation.clean).toBe(false);
  });
});

describe("metrics reader", () => {
  it("maps rows honestly: UNCERTAIN is a cost hole, open attempt breaks coverage", async () => {
    const t0 = new Date("2026-12-13T00:00:00Z"), t1 = new Date("2026-12-13T01:00:00Z");
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM tasks")) {
          return { rows: [
            { id: "m1", created_at: t0, updated_at: t1, status: "COMPLETED" },
            { id: "m2", created_at: t0, updated_at: t1, status: "FAILED" },
            { id: "m3", created_at: t0, updated_at: t1, status: "COMPLETED" },
          ] };
        }
        if (sql.includes("FROM operation_attempts")) {
          return { rows: [
            { id: "a1", task_id: "m1", status: "CONFIRMED" },
            { id: "a2", task_id: "m1", status: "FAILED" },
            { id: "a3", task_id: "m2", status: "DISPATCHING" },
            { id: "a4", task_id: "m3", status: "UNCERTAIN" },
          ] };
        }
        if (sql.includes("FROM cost_ledger")) {
          return { rows: [
            { attempt_id: "a1", confirmed: "700", estimated: null },
            { attempt_id: "a2", confirmed: "50", estimated: null },
          ] };
        }
        if (sql.includes("FROM user_settings")) return { rows: [] };
        if (sql.includes("FROM notifications")) return { rows: [] };
        throw Error("unexpected query: " + sql);
      },
    };
    const summary = await readMissionMetrics(pool as never, "user-1", t0.getTime(), t1.getTime() + 1);
    expect(summary.missions.counted).toBe(3);
    // m1 fully covered: 700 + 50. m2 has an open attempt and m3 an
    // UNCERTAIN one: both report unknown cost, never a partial sum.
    expect(summary.confirmedCostMicrousd).toEqual({ total: null, missingMissions: 2 });
    expect(summary.inputTokens.total).toBeNull();
    expect(summary.attempts.uncertain).toBe(1);
    expect(summary.perMission).toEqual([
      { missionId: "m1", confirmedCostMicrousd: 750, estimatedCostMicrousd: null },
      { missionId: "m2", confirmedCostMicrousd: null, estimatedCostMicrousd: null },
      { missionId: "m3", confirmedCostMicrousd: null, estimatedCostMicrousd: null },
    ]);
  });

  it("ops limits parse: unset or invalid disables the alert", () => {
    expect(opsLimitsFromEnv({})).toEqual({
      costLimitMicrousd: null, failedMissionLimit: null, p95LatencyLimitMs: null, alertOnUncertainAttempts: false,
    });
    expect(opsLimitsFromEnv({
      AION_OPS_COST_LIMIT_MICROUSD: "1000", AION_OPS_FAILED_MISSION_LIMIT: "-1",
      AION_OPS_P95_LATENCY_LIMIT_MS: "abc", AION_OPS_ALERT_ON_UNCERTAIN: "1",
    })).toEqual({
      costLimitMicrousd: 1000, failedMissionLimit: null, p95LatencyLimitMs: null, alertOnUncertainAttempts: true,
    });
  });
});
