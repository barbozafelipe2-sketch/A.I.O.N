import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuthClient, AuthPool } from "../auth/identity.js";
import type { AuthSql } from "../auth/postgres.js";
import { createSkillExecutionGate, type SkillUsageRecord } from "./execution.js";
import { nativeContracts, type NativeContract } from "./native-contracts.js";
import { createSkillRegistry } from "./registry.js";

/**
 * Generic owner runtime for the native contracts of native-contracts.ts.
 * It mirrors native-runtime.ts (Task Management) per contract: identity is
 * pinned to the catalog source (handlerVersion:revision:sha256), approval
 * and revocation are owner acts recorded in skill_versions + audit_events,
 * and execution runs only through the Fase 06 gate with the approval
 * revalidated inside the same transaction. Nothing here approves a skill:
 * without the owner's APPROVED row for the current pin, every path fails
 * closed and the denial is recorded.
 */
const registry = createSkillRegistry();

export function contractIdentity(contract: NativeContract) {
  const pin = registry.get(contract.skillId)?.source;
  return pin ? Object.freeze({
    sourceSha256: pin.sha256,
    handlerVersion: contract.handlerVersion,
    sourceRef: contract.handlerVersion + ":" + pin.revision + ":" + pin.sha256,
  }) : null;
}

type Version = {
  id: string; version: number; status: string; content_hash: string;
  source_ref: string; approval_ref: string | null; granted_permissions: unknown;
};

async function latest(db: AuthSql, userId: string, skillId: string,
  lock: "" | "FOR SHARE OF v" | "FOR UPDATE OF v" = "") {
  const { rows: [row] } = await db.query<Version>(`
    SELECT v.id,v.version,v.status,v.content_hash,v.source_ref,v.approval_ref,v.granted_permissions
    FROM skill_versions v JOIN users u ON u.id=v.user_id AND u.status='ACTIVE'
    WHERE v.user_id=$1 AND v.skill_id=$2 ORDER BY v.version DESC LIMIT 1 ${lock}
  `, [userId, skillId]);
  return row;
}

export async function approvedContract(db: AuthSql, userId: string, contract: NativeContract, lock = false) {
  const identity = contractIdentity(contract);
  const row = await latest(db, userId, contract.skillId, lock ? "FOR SHARE OF v" : "");
  if (!identity || !row || row.status !== "APPROVED" || row.content_hash !== identity.sourceSha256 ||
    row.source_ref !== identity.sourceRef || !row.approval_ref ||
    JSON.stringify(row.granted_permissions) !== JSON.stringify(contract.permissions)) return null;
  const event = await db.query(`
    SELECT id FROM audit_events WHERE id::text=$3 AND user_id=$1 AND actor_type='USER'
      AND event_type='NATIVE_SKILL_APPROVED' AND resource_type='SKILL' AND resource_id=$2
      AND safe_metadata->>'version'=$4 AND safe_metadata->>'sourceRef'=$5
  `, [userId, contract.skillId, row.approval_ref, String(row.version), identity.sourceRef]);
  return event.rows.length === 1 ? Object.freeze({ approvalRef: row.approval_ref, version: row.version }) : null;
}

export async function describeContract(db: AuthSql, userId: string, contract: NativeContract) {
  const row = await latest(db, userId, contract.skillId);
  const current = await approvedContract(db, userId, contract);
  const identity = contractIdentity(contract);
  const { rows: [sample] } = await db.query<{ runs: number; withResult: number }>(`
    SELECT count(*)::int AS runs,(count(*) FILTER (WHERE events.metric='1'))::int AS "withResult"
    FROM (SELECT safe_metadata->>'utility' AS metric FROM audit_events
      WHERE user_id=$1 AND event_type='SKILL_USED' AND resource_type='SKILL' AND resource_id=$2
      ORDER BY occurred_at DESC,id DESC LIMIT 50) events
  `, [userId, contract.skillId]);
  return { skillId: contract.skillId, handlerVersion: contract.handlerVersion, tool: contract.tool,
    sourceSha256: identity?.sourceSha256 ?? null, sourceRef: identity?.sourceRef ?? null,
    permissions: contract.permissions, version: row?.version ?? 0,
    approved: current?.version === (row?.version ?? 0),
    recentUse: { limit: 50, runs: sample?.runs ?? 0, withResult: sample?.withResult ?? 0,
      metric: "NONEMPTY_SCOPED_RESULT", incrementalToolCostMicrousd: 0 } };
}

export async function describeAllContracts(db: AuthSql, userId: string) {
  return Promise.all(nativeContracts.map(contract=>describeContract(db,userId,contract)));
}

export async function changeContract(pool: AuthPool, userId: string, contract: NativeContract, input: {
  action: "APPROVE" | "REVOKE"; expectedVersion: number; sourceSha256?: string; sourceRef?: string; handlerVersion?: string; reviewed?: boolean;
}) {
  const identity = contractIdentity(contract);
  if (!identity || input.action === "APPROVE" && (!input.reviewed || input.sourceSha256 !== identity.sourceSha256 ||
    input.handlerVersion !== contract.handlerVersion || input.sourceRef !== identity.sourceRef)) return null;
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    // The existing index allocates names globally. Serialize revision numbers
    // but do not grant one tenant's records to any other tenant.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["aion.native.skill:" + contract.skillId]);
    const { rows: [owner] } = await db.query("SELECT id FROM users WHERE id=$1 AND status='ACTIVE' FOR SHARE", [userId]);
    const prior = owner ? await latest(db, userId, contract.skillId, "FOR UPDATE OF v") : undefined;
    if (!owner || (prior?.version ?? 0) !== input.expectedVersion ||
      (input.action === "REVOKE" && prior?.status !== "APPROVED")) {
      await db.query("ROLLBACK"); return null;
    }
    const { rows: [number] } = await db.query<{ version: number }>(
      "SELECT coalesce(max(version),0)+1 AS version FROM skill_versions WHERE skill_id=$1", [contract.skillId]);
    if (!number || !Number.isSafeInteger(number.version)) throw Error("NATIVE_SKILL_VERSION_UNAVAILABLE");
    if (prior?.status === "APPROVED") await db.query("UPDATE skill_versions SET status='RETIRED' WHERE id=$1 AND user_id=$2", [prior.id, userId]);
    const approval = randomUUID(), active = input.action === "APPROVE";
    await db.query(`INSERT INTO audit_events(id,user_id,actor_type,actor_id,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,$2,'USER',$2::uuid::text,$3,'SKILL',$4,$5::jsonb,clock_timestamp())`,
      [approval, userId, active ? "NATIVE_SKILL_APPROVED" : "NATIVE_SKILL_REVOKED", contract.skillId,
        JSON.stringify({ version: number.version, sourceRef: identity.sourceRef, previousVersion: prior?.version ?? null, review: "OWNER_ATTESTED" })]);
    await db.query(`INSERT INTO skill_versions(user_id,skill_id,version,content_hash,source_ref,approval_ref,granted_permissions,status)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
      [userId, contract.skillId, number.version, identity.sourceSha256, identity.sourceRef, active ? approval : null,
        JSON.stringify(active ? contract.permissions : []), active ? "APPROVED" : "RETIRED"]);
    await db.query("COMMIT");
    return { skillId: contract.skillId, version: number.version, approved: active };
  } catch (e) { await db.query("ROLLBACK").catch(() => undefined); throw e; }
  finally { db.release(); }
}

async function record(db: AuthClient, usage: SkillUsageRecord) {
  await db.query(`INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,correlation_id,
     safe_metadata,occurred_at) VALUES($1,'SYSTEM','aion-native-skills',$2,'SKILL',$3,$4,$5::jsonb,$6)`,
    [usage.userId, usage.eventType, usage.skillId, usage.taskId,
      JSON.stringify({ approvalRef: usage.approvalRef, denialReason: usage.denialReason,
        grantedPermissions: usage.grantedPermissions, costMicrousd: 0 }), usage.occurredAt]);
}

/** Runs only within the owner execution transaction. The allowlisted
 * handler is injected by AION, never read from upstream skill content. */
export async function runApprovedContract<T>(db: AuthClient, input: {
  userId: string; taskId: string; approvalRef: string; version: number; contract: NativeContract;
}, runNative: () => Promise<T>) {
  const contract = input.contract;
  const current = await approvedContract(db, input.userId, contract, true);
  const gate = createSkillExecutionGate({
    homologation: { homologationFor: async id => id === contract.skillId && current &&
      current.approvalRef === input.approvalRef && current.version === input.version
      ? { status: "APPROVED", approvalRef: current.approvalRef, grantedPermissions: contract.permissions } : null },
    usage: { recordUsage: entry => record(db, entry) },
  });
  const binding = await gate.bindTaskSkills({ userId: input.userId, taskId: input.taskId,
    trigger: contract.trigger, explicit:[contract.skillId], requestedPermissions: contract.permissions });
  if (!binding.authorized.some(item => item.record.id === contract.skillId)) return null;
  const result = await runNative();
  const serialized = JSON.stringify(result) ?? "null";
  const digest = createHash("sha256").update(serialized).digest("hex");
  const utility = serialized !== "null" && serialized !== "{}" && serialized !== "[]" ? 1 : 0;
  await db.query(`INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,correlation_id,
    safe_metadata,occurred_at) VALUES($1,'SYSTEM','aion-native-skills','SKILL_USED','SKILL',$2,$3,$4::jsonb,clock_timestamp())`,
    [input.userId, contract.skillId, input.taskId,
      JSON.stringify({ version: input.version, approvalRef: input.approvalRef, handlerVersion: contract.handlerVersion,
        digest, resultCount: Array.isArray(result) ? result.length : 1,
        utility, utilityBasis: "NONEMPTY_SCOPED_RESULT", costMicrousd: 0 })]);
  return result;
}

/** Usage from explicit owner and settled chat calls shares one serialized quota. */
export async function nativeContractQuota(db: AuthClient,userId:string,skillId:string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["aion.native.skill:"+skillId]);
  const {rows:[rate]}=await db.query<{count:number}>(`SELECT count(*)::int AS count FROM (
    SELECT id FROM audit_events WHERE user_id=$1 AND event_type='SKILL_USED' AND actor_id='aion-native-skills'
      AND resource_id=$2 AND occurred_at>clock_timestamp()-interval '1 minute' LIMIT 12) recent`,[userId,skillId]);
  return !!rate&&rate.count<12;
}

const adapter = "aion.native.contracts.v1";
const opaqueId = z.string().uuid();
const envelope = z.object({
  requestId: opaqueId,
  expectedVersion: z.number().int().positive(),
  input: z.unknown(),
}).strict();
const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function receiptSchema(contract: NativeContract) {
  return z.object({
    skillId: z.literal(contract.skillId), adapter: z.literal(adapter),
    handlerVersion: z.literal(contract.handlerVersion),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/), approvalRef: opaqueId,
    approvalVersion: z.number().int().positive(),
    result: contract.outputSchema, resultSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict();
}

/** Explicit owner invocation of one native contract, without any model
 * call. Mirrors readApprovedMissionStatus: owner session + dispatch switch
 * in one transaction, per-skill rate limit, idempotent replay bound to the
 * same input and the still-valid approval. */
export async function executeContract(pool: AuthPool, userId: string, sessionId: string,
  contract: NativeContract, value: unknown, ephemeralScan=false) {
  if(ephemeralScan!==["guardiao-de-segredo","prompt-injection-defense"].includes(contract.skillId))return {kind:"UNAVAILABLE" as const};
  const parsed = envelope.safeParse(value);
  if (!parsed.success) return { kind: "INVALID_INPUT" as const };
  const input = contract.inputSchema.safeParse(parsed.data.input);
  if (!input.success) return { kind: "INVALID_INPUT" as const };
  const identity = contractIdentity(contract);
  if (!identity) return { kind: "UNAVAILABLE" as const };
  const route = "NATIVE_SKILL_CONTRACT_V1:" + contract.skillId;
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const { rows: [owner] } = await db.query(`SELECT c.user_id FROM system_controls c
      JOIN users u ON u.id=c.user_id AND u.status='ACTIVE'
      JOIN sessions s ON s.user_id=u.id AND s.id=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      WHERE c.user_id=$1 AND c.dispatch_enabled FOR UPDATE OF c FOR SHARE OF s`, [userId, sessionId]);
    if (!owner) { await db.query("ROLLBACK"); return { kind: "UNAVAILABLE" as const }; }
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["aion.native.skill:"+contract.skillId]);
    const approved = await approvedContract(db, userId, contract, true);
    if (!approved || approved.version !== parsed.data.expectedVersion) {
      await db.query("ROLLBACK"); return { kind: "APPROVAL_CHANGED" as const };
    }
    const payloadHash = ephemeralScan ? null : digestOf([adapter, contract.skillId, input.data, approved.version, approved.approvalRef, identity.sourceRef]);
    if(ephemeralScan){
      // No fingerprint of source text and no reusable receipt. Only reject
      // repeated opaque request identifiers through the existing audit row.
      const duplicate=await db.query(`SELECT id FROM audit_events WHERE user_id=$1
        AND event_type='NATIVE_SKILL_CONTRACT_RECEIPT' AND resource_id=$2 AND correlation_id=$3 LIMIT 1`,
        [userId,contract.skillId,parsed.data.requestId]);
      if(duplicate.rows.length){await db.query("ROLLBACK");return {kind:"CONFLICT" as const};}
    }
    const { rows: [prior] } = ephemeralScan ? {rows:[]} : await db.query<{ status: string; payload_hash: string; response_ref: string | null }>(
      "SELECT status,payload_hash,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3 FOR UPDATE",
      [userId, route, parsed.data.requestId]);
    if (prior) {
      if (prior.status !== "COMPLETE" || prior.payload_hash !== payloadHash || !prior.response_ref) {
        await db.query("ROLLBACK"); return { kind: "CONFLICT" as const };
      }
      const saved = receiptSchema(contract).parse(JSON.parse(prior.response_ref));
      if (saved.approvalRef !== approved.approvalRef || saved.approvalVersion !== approved.version ||
        saved.sourceSha256 !== identity.sourceSha256 || saved.resultSha256 !== digestOf(saved.result))
        throw Error("SKILL_RECEIPT_INTEGRITY");
      if(["knowledge-retrieval","ancora","automacao-de-monitoramento"].includes(contract.skillId)){
        const current=contract.outputSchema.parse(await contract.run(db,userId,input.data));
        if(digestOf(current)!==saved.resultSha256){await db.query("ROLLBACK");return {kind:"CONFLICT" as const};}
      }
      await db.query("COMMIT"); return { kind: "OK" as const, receipt: saved, replayed: true };
    }
    if (!await nativeContractQuota(db,userId,contract.skillId)) { await db.query("ROLLBACK"); return { kind: "RATE_LIMIT" as const }; }
    const raw = await runApprovedContract(db, { userId, taskId: parsed.data.requestId,
      approvalRef: approved.approvalRef, version: approved.version, contract },
      () => contract.run(db, userId, input.data));
    if (raw === null || raw === undefined) { await db.query("COMMIT"); return { kind: "APPROVAL_CHANGED" as const }; }
    const result = contract.outputSchema.parse(raw);
    const receipt = receiptSchema(contract).parse({ skillId: contract.skillId, adapter,
      handlerVersion: contract.handlerVersion, sourceSha256: identity.sourceSha256,
      approvalRef: approved.approvalRef, approvalVersion: approved.version,
      result, resultSha256: digestOf(result) });
    if(!ephemeralScan)await db.query(`INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,status,response_ref)
      VALUES($1,$2,$3,$4,'COMPLETE',$5)`, [userId, route, parsed.data.requestId, payloadHash, JSON.stringify(receipt)]);
    await db.query(`INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,correlation_id,safe_metadata,occurred_at)
      VALUES($1,'SYSTEM','NATIVE_SKILL_CONTRACT_RECEIPT','SKILL',$2,$3,$4::jsonb,clock_timestamp())`,
      [userId, contract.skillId, parsed.data.requestId,
        JSON.stringify({ approvalRef: approved.approvalRef, version: approved.version,
          resultSha256: receipt.resultSha256, adapter })]);
    await db.query("COMMIT"); return { kind: "OK" as const, receipt, replayed: false };
  } catch (error) { await db.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { db.release(); }
}
