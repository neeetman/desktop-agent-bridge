import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { job } from '../../scripts/dev/gemini-media.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openQueue } from '../../scripts/dev/gemini-queue.mjs';
import { DatabaseSync } from 'node:sqlite';

test('web MCP rejects removed desktop mode without silently using Chrome',t=>{
  const entry=fileURLToPath(new URL('../../scripts/dev/gemini-media.mjs',import.meta.url));
  const input=[
    {id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}},
    {id:2,method:'tools/list'},
    {id:3,method:'tools/call',params:{name:'gemini_job',arguments:{id:'../escape'}}}
  ].map(x=>JSON.stringify({jsonrpc:'2.0',...x})).join('\n')+'\n';
  assert.throws(()=>execFileSync(process.execPath,[entry,'--desktop'],{input,stdio:'pipe'}),{status:2});
  const out=execFileSync(process.execPath,[entry],{
    input,encoding:'utf8',env:{...process.env,LOCALAPPDATA:fixture(t)}
  }).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(out[0].result.serverInfo.name,'gemini-web-p0');
  assert.deepEqual(out[1].result.tools.map(x=>x.name),['gemini_image','gemini_music','gemini_job']);
  assert.equal(out[2].error.message,'invalid_id');
});

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dab-media-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
const args={id:'sample-123',kind:'image',prompt:'test'};
test('continuations require a completed same-kind parent and bind each turn to its own id',async t=>{
  const base=fixture(t),seen=[];
  const q=openQueue(base,async (input,mark)=>{
    seen.push(input);
    mark('submitting');
    mark('submitted');
    mark('downloading',{conversation:'a'.repeat(64)});
  },()=>({bytes:7}));
  const edit={...args,id:'edit-1234',parentId:args.id,prompt:'change to green'};
  try {
    assert.throws(()=>q.request(edit),/invalid_parent/);
    q.request(args);
    assert.throws(()=>q.request(edit),/invalid_parent/);
    await q.drain();
    assert.throws(()=>q.request({...edit,kind:'music'}),/invalid_parent/);
    q.request(edit);
    await q.drain();
    assert.equal(seen[1].conversation,'a'.repeat(64));
    assert.equal(seen[1].previous,q.request(args).promptDigest);
    assert.equal(q.request(edit).turn,2);
    assert.throws(()=>q.request({...edit,parentId:undefined}),/id_conflict/);
    q.request({...edit,id:'edit-5678',parentId:edit.id});
    await q.drain();
    assert.deepEqual(seen.map(x=>x.turn),[1,2,3]);
  } finally {q.close()}
});
test('independent clients serialize, deduplicate and resume only queued requests',async t=>{
  const base=fixture(t);
  const calls=[];
  let running=false;
  async function run(input,mark) {
    assert.equal(running,false);
    running=true;
    calls.push(input.id);
    mark('submitting');
    await new Promise(resolve=>setTimeout(resolve,15));
    mark('submitted');
    mark('downloading');
    running=false;
  }
  const connect=()=>openQueue(base,run,()=>({bytes:7}));
  const first=connect();
  assert.equal(first.request(args).status,'queued');
  first.close();
  const a=connect(),b=connect();
  try {
    const music={...args,id:'music-1234',kind:'music',format:'mp4'};
    b.request(music);
    assert.throws(()=>a.request({...music,format:'mp3'}),/id_conflict/);
    assert.throws(()=>a.request({...music,format:'wav'}),/invalid_input/);
    const work=Promise.all([a.drain(),b.drain()]);
    assert.equal(b.request(args).status,'submitting');
    assert.equal((await b.wait(args.id,1500)).bytes,7);
    await work;
    assert.deepEqual(calls,[args.id,music.id]);
    assert.equal(a.request(music).status,'completed');
  } finally {a.close();b.close()}
});
for (const [stage,expected] of Object.entries({preparing:'not_submitted',submitting:'unknown',submitted:'unknown',downloading:'completed'})) {
  test('queue worker crash at '+stage+' never replays the request',async t=>{
    const base=fixture(t);
    let calls=0;
    const q=openQueue(base,()=>{calls++},()=>({bytes:99}),()=>false);
    try {
      q.request(args);
      const db=new DatabaseSync(join(base,'media.sqlite'));
      db.prepare('UPDATE jobs SET owner=100,state=?,prompt=NULL').run(stage);
      db.close();
      await q.drain();
      assert.equal(q.request(args).status,expected);
      assert.equal(calls,0);
    } finally {q.close()}
  });
}
test('missing output never gets promoted after a download crash',async t=>{
  const base=fixture(t);
  const q=openQueue(base,()=>assert.fail(),()=>{throw Error('missing')},()=>false);
  try {
    q.request(args);
    const db=new DatabaseSync(join(base,'media.sqlite'));
    db.exec("UPDATE jobs SET owner=100,state='downloading'");
    db.close();
    assert.equal(q.request(args).status,'unknown');
  } finally {q.close()}
});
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
