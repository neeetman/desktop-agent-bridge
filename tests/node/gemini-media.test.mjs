import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { job } from '../../scripts/dev/gemini-media.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('desktop MCP exposes status and isolates job reads without launching Gemini',t=>{
  const entry=fileURLToPath(new URL('../../scripts/dev/gemini-media.mjs',import.meta.url));
  const input=[
    {id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}},
    {id:2,method:'tools/list'},
    {id:3,method:'tools/call',params:{name:'gemini_job',arguments:{id:'../escape'}}}
  ].map(x=>JSON.stringify({jsonrpc:'2.0',...x})).join('\n')+'\n';
  const out=execFileSync(process.execPath,[entry,'--desktop'],{
    input,encoding:'utf8',env:{...process.env,LOCALAPPDATA:fixture(t)}
  }).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(out[0].result.serverInfo.name,'gemini-windows');
  assert.deepEqual(out[1].result.tools.map(x=>x.name),['gemini_image','gemini_music','gemini_job','gemini_status']);
  assert.equal(out[2].error.message,'invalid_id');
});

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dab-media-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
const args={id:'sample-123',kind:'image',prompt:'test'};
test('polling and duplicate submission do not requeue a job',async t=>{
  const base=fixture(t);
  const tasks=[];
  const submit=()=>job(base,args,async()=>{throw Error('offline')},fn=>tasks.push(fn));
  assert.equal((await submit()).status,'queued');
  assert.equal((await submit()).status,'queued');
  assert.equal(tasks.length,1);
  await tasks[0]();
  assert.equal((await job(base,{id:args.id})).status,'not_submitted');
});
test('ambiguous send never dispatches twice, even across clients', async t=>{
  const base=fixture(t);
  let calls=0;
  const run=async mark=>{
    calls++;
    mark('submitting');
    assert.equal((await job(base,args,run)).status,'submitting');
    throw Error('sensitive diagnostic');
  };
  const result=await job(base,args,run);
  assert.equal(result.status,'unknown');
  assert.deepEqual(await job(base,args,run),result);
  assert.deepEqual(await job(base,{id:args.id}),result);
  assert.doesNotMatch(JSON.stringify(result),/sensitive|test/);
  await assert.rejects(job(base,{...args,kind:'music'},run),/id_conflict/);
  assert.equal(calls,1);
});
test('reject unsafe id and distinguish preflight failure',async t=>{
  const base=fixture(t);
  await assert.rejects(job(base,{id:'../escape'}),/invalid_id/);
  assert.equal((await job(base,args,async()=>{throw Error('offline')})).status,'not_submitted');
});
