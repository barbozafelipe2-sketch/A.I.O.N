import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {build} from "esbuild";
import {pathToFileURL} from "node:url";
import {workerServer,handleCreate,handleAccepted} from "../../workers/netlify-agent-runner/worker.mjs";

for (const [model,agent] of [["claude-sonnet-4","claude"],["gpt-6.3-astra","codex"]]) test(`worker ${agent} accepts once, persists scope and never replays uncertain charges`,async()=>{
  const dir=mkdtempSync(join(tmpdir(),"runner-test-"));
  const cfg={dataDir:dir,cloneDir:dir,repository:"fixture/demo",allowedFiles:new Set(["src/a.ts"]),
    project:randomUUID(),model};
  const job={operation:randomUUID(),repo:cfg.repository,files:["src/a.ts"],objective:"Review code",
    branch:"aion/check",baseSha:"a".repeat(40)};
  cfg.secret=randomUUID();
  const old=process.env.PATH;
  const server=workerServer(cfg);
  try{
    const outfile=join(dir,"transport.mjs");
    await build({entryPoints:["src/server/coding/netlify-worker-transport.ts"],bundle:true,platform:"node",format:"esm",outfile});
    const {NetlifyWorkerTransport,createNetlifyWorkerTransport}=await import(pathToFileURL(outfile).href);
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    const url="http://127.0.0.1:"+server.address().port;
    const transport=createNetlifyWorkerTransport({AION_RUNNER_WORKER_URL:url,AION_RUNNER_WORKER_SECRET:cfg.secret,AION_RUNNER_PROJECT_ID:cfg.project,AION_RUNNER_MODEL:model});
    assert.ok(transport);
    const request={...job,signal:AbortSignal.timeout(10000)};
    process.env.PATH=dir;
    writeFileSync(join(dir,"git"),'#!/bin/sh\ncase "$*" in\n *ls-remote*) printf "'+job.baseSha+'\\trefs/heads/aion/check\\n";;\n *) echo https://github.com/fixture/demo.git;;\nesac\n',{mode:0o700});
    const calls=join(dir,"calls");
    const fake=output=>writeFileSync(join(dir,"netlify"),'#!/bin/sh\n[ "$1" = agents:create ] && [ "$2" = --agent ] && [ "$3" = '+agent+' ] && [ "$4" = --model ] && [ "$5" = '+model+' ] || exit 1\necho call >> "'+calls+'"\necho '+JSON.stringify(output).replaceAll('"','\\"')+'\n',{mode:0o700});
    fake({id:"job1",state:"new",site_id:cfg.project,branch:job.branch});
    await assert.rejects(handleCreate(cfg,{...job,baseSha:"b".repeat(40)}),/BASE_MISMATCH/);
    await assert.rejects(new NetlifyWorkerTransport({...cfg,url,secret:randomUUID()}).createRun(request));
    assert.deepEqual(await transport.createRun(request),{jobId:"job1"});
    assert.deepEqual(await transport.recoverAcceptedRun(request),{jobId:"job1"});
    const accepted=await handleCreate(cfg,job);
    assert.equal(accepted.body.jobId,"job1");
    assert.deepEqual(await handleCreate(cfg,job),accepted);
    assert.equal(handleAccepted(cfg,job).body.jobId,"job1");
    await assert.rejects(handleCreate(cfg,{...job,objective:"other"}),/INTENT_CONFLICT/);
    fake({id:"job2",site_id:randomUUID(),state:"new"});
    const uncertain={...job,operation:randomUUID()};
    for(let i=0;i<2;i++)assert.equal((await handleCreate(cfg,uncertain)).body.error,"UNCERTAIN_DISPATCH");
    assert.equal(readFileSync(calls,"utf8"),"call\ncall\n");
  }finally{server.close();process.env.PATH=old;rmSync(dir,{recursive:true,force:true});}
});
