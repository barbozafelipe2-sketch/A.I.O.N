import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { measureRelease, releaseDigest } from "./release-contract.mjs";

function checkedHead() {
  const sha = execFileSync("git",["rev-parse","--verify","HEAD"],{encoding:"utf8"}).trim();
  if (process.env.COMMIT_REF && process.env.COMMIT_REF !== sha) throw new Error("RELEASE_BUILD_SHA_MISMATCH");
  const changes = execFileSync("git",["status","--porcelain","--untracked-files=all"],{encoding:"utf8"});
  if (changes.trim()) throw new Error("RELEASE_SOURCE_DIRTY");
  return sha;
}
const commitSha = checkedHead();
execFileSync("npm",["run","build"],{stdio:"inherit"});
if (checkedHead()!==commitSha) throw new Error("RELEASE_SOURCE_CHANGED");
const release = await measureRelease({commitSha,assetsDir:"dist",migrationsDir:"db/migrations"});
if (checkedHead()!==commitSha) throw new Error("RELEASE_SOURCE_CHANGED");
await writeFile("dist/aion-release.json",JSON.stringify(release)+"\n",{flag:"wx"});
console.log(JSON.stringify({release,seal:releaseDigest(release)}));
