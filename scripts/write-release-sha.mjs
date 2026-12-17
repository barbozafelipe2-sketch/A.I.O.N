// Stamp the same checkout used by the frontend build and the release seal.
// A diagnostic, not proof that a worker, database or provider is ready.
import {execFileSync} from "node:child_process";
import {writeFile} from "node:fs/promises";

const cwd=new URL("../",import.meta.url);
const commit=execFileSync("git",["rev-parse","--verify","HEAD"],{cwd,encoding:"utf8"}).trim();
if(!/^[a-f0-9]{40}$/.test(commit)||(process.env.COMMIT_REF&&process.env.COMMIT_REF!==commit))
  throw Error("RELEASE_COMMIT_MISMATCH");
await writeFile(new URL("dist/release.json",cwd),JSON.stringify({commit})+"\n",{encoding:"utf8",flag:"wx"});
