import { createHash } from "node:crypto";
import { readdir, readFile, lstat } from "node:fs/promises";
import { join } from "node:path";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,96}$/;
const STAMP = "aion-release.json";

export async function digestDirectory(root, { exclude = [] } = {}) {
  const entries = [];
  let total = 0;
  async function walk(path, prefix, depth) {
    if (depth > 24) throw new Error("RELEASE_STRUCTURE_LIMIT");
    for (const name of (await readdir(path)).sort()) {
      if (!/^[A-Za-z0-9_.@+-]{1,200}$/.test(name)) throw new Error("RELEASE_FILE_NAME_INVALID");
      const ref = prefix + name;
      const child = join(path, name);
      const info = await lstat(child);
      if (info.isSymbolicLink()) throw new Error("RELEASE_SYMLINK_DENIED");
      if (info.isDirectory()) { await walk(child, ref + "/", depth + 1); continue; }
      if (!info.isFile()) throw new Error("RELEASE_FILE_INVALID");
      if (exclude.includes(ref)) continue;
      if (entries.length >= 4096 || info.size > 32*1024*1024 || (total += info.size) > 128*1024*1024) throw new Error("RELEASE_FILE_LIMIT");
      const bytes = await readFile(child);
      if (bytes.length !== info.size) throw new Error("RELEASE_FILE_CHANGED");
      entries.push([ref, bytes.length, hash(bytes)]);
    }
  }
  if (!(await lstat(root)).isDirectory()) throw new Error("RELEASE_DIRECTORY_REQUIRED");
  await walk(root, "", 0);
  if (!entries.length) throw new Error("RELEASE_FILES_MISSING");
  entries.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return hash(JSON.stringify(entries));
}

export async function measureRelease({ commitSha, assetsDir, migrationsDir }) {
  if (!SHA.test(commitSha)) throw new Error("RELEASE_EXACT_SHA_REQUIRED");
  const [assetsSha256, migrationsSha256] = await Promise.all([
    digestDirectory(assetsDir, { exclude:[STAMP] }),
    digestDirectory(migrationsDir),
  ]);
  return { version:1, commitSha, assetsSha256, migrationsSha256 };
}

export function releaseDigest(release) {
  if (release?.version !== 1 || !SHA.test(release.commitSha) || !DIGEST.test(release.assetsSha256) ||
      !DIGEST.test(release.migrationsSha256)) throw new Error("INVALID_RELEASE_STAMP");
  return hash(JSON.stringify([release.version,release.commitSha,release.assetsSha256,release.migrationsSha256]));
}

/** Trusted candidate seal is independently recorded, not computed from the observed stamp. */
export function verifyPublication({ expectedSeal, siteId, deployId, observation }) {
  if (!DIGEST.test(expectedSeal) || !ID.test(siteId) || !ID.test(deployId)) throw new Error("INVALID_PUBLISH_ANCHOR");
  if (observation?.siteId !== siteId || observation?.deployId !== deployId || observation?.context !== "production")
    throw new Error("PUBLISHED_DEPLOY_ID_MISMATCH");
  const seal = releaseDigest(observation.publicStamp);
  if (seal !== expectedSeal || observation.providerCommitSha !== observation.publicStamp.commitSha ||
      observation.observedAssetsSha256 !== observation.publicStamp.assetsSha256)
    throw new Error("PUBLISHED_RELEASE_DIGEST_MISMATCH");
  const { version,commitSha,assetsSha256,migrationsSha256 } = observation.publicStamp;
  return Object.freeze({siteId,deployId,seal,version,commitSha,assetsSha256,migrationsSha256});
}

export function rollbackPlanDigest({ ownerId, current, target, expiresMs }) {
  if (!ID.test(ownerId) || !ID.test(current?.siteId) || target?.siteId !== current.siteId ||
      !ID.test(current?.deployId) || !ID.test(target?.deployId) || current.deployId === target.deployId ||
      current.seal !== releaseDigest(current) || target.seal !== releaseDigest(target) ||
      !Number.isSafeInteger(expiresMs) || expiresMs <= 0)
    throw new Error("INVALID_ROLLBACK_PLAN");
  return hash(JSON.stringify([ownerId,current.siteId,current.deployId,current.seal,target.deployId,target.seal,expiresMs]));
}

/** Pure operator review; never switches deploys, mutates data or claims authorization consumed. */
export function reviewRollback(plan, trustedAuthorization, observedCurrent, nowMs) {
  const planSha256=rollbackPlanDigest(plan);
  if (!Number.isSafeInteger(nowMs) || nowMs<0 || nowMs>=plan.expiresMs ||
      !trustedAuthorization || trustedAuthorization.revoked !== false ||
      trustedAuthorization.ownerId!==plan.ownerId || trustedAuthorization.planSha256!==planSha256)
    return { status:"BLOCKED_AUTHORIZATION", planSha256 };
  if (observedCurrent?.deployId!==plan.current.deployId || observedCurrent?.siteId!==plan.current.siteId ||
      observedCurrent?.seal!==plan.current.seal || releaseDigest(observedCurrent)!==plan.current.seal)
    return { status:"BLOCKED_BASELINE_CHANGED", planSha256 };
  if (plan.current.migrationsSha256!==plan.target.migrationsSha256)
    return { status:"BLOCKED_SCHEMA_REVIEW_REQUIRED", planSha256 };
  return { status:"READY_FOR_MANUAL_OPERATOR_REVIEW", planSha256, deployId:plan.target.deployId,
    actions:["KEEP_DISPATCH_OFF","RECHECK_CURRENT_AND_AUTHORIZATION","OPERATOR_SWITCH_EXACT_DEPLOY","REVERIFY_PUBLISHED_SEAL"] };
}
