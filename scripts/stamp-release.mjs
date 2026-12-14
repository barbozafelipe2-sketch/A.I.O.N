import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { measureRelease, releaseDigest } from "./release-contract.mjs";

const commitSha = execFileSync("git",["rev-parse","--verify","HEAD"],{encoding:"utf8"}).trim();
if (process.env.COMMIT_REF && process.env.COMMIT_REF !== commitSha)
  throw new Error("RELEASE_BUILD_SHA_MISMATCH");
const changes = execFileSync("git",["status","--porcelain","--untracked-files=no"],{encoding:"utf8"});
if (changes.trim()) throw new Error("TRACKED_RELEASE_SOURCE_DIRTY");
const release = await measureRelease({commitSha,assetsDir:"dist",migrationsDir:"db/migrations"});
await writeFile("dist/aion-release.json",JSON.stringify(release)+"\n",{flag:"wx"});
console.log(JSON.stringify({release,seal:releaseDigest(release)}));
