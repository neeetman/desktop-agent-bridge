import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { GeminiDesktop } from '../../src/adapters/gemini/gemini-desktop.mjs';
import { GeminiQueue } from '../../src/adapters/gemini/gemini-queue.mjs';
import { publish, destination } from '../../src/adapters/gemini/gemini-artifacts.mjs';
import { startRouter } from '../../src/mcp/peer-router.mjs';

const request = {kind:'text',prompt:'synthetic example',idempotencyKey:'one'};
function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(),'dab-queue-'));
  const calls = [];
  const adapter = {
    async prepare(){},
    async submit(j){ calls.push(j.turn); return 'synthetic'; },
    async wait({remote,turn}) { return {remote,turn,answer:'reply ' + turn}; },
    async status(){ return {}; }
  };
  const options = { directory:join(dir,'queue'),root:join(dir,'output'),adapter };
  const queue = new GeminiQueue(options);
  t.after(async () => {
    if (!queue.closed) await queue.close();
    fs.rmSync(dir,{recursive:true,force:true});
  });
  return {queue,options,adapter,calls,dir};
}

test('serialized jobs, lock, strict validation, replay, cancellation and parent chain',async t => {
  const {queue,options,calls} = setup(t);
  assert.throws(() => new GeminiQueue(options),/locked/);
  for (const patch of [{outputDir:'../escape'},{outputDir:'CON'},{prompt:'a\nb'},{format:'mp4'},{extra:true}])
    await assert.rejects(queue.call('gemini_generate',{...request,...patch}));
  const a = queue.enqueue(request);
  assert.equal(queue.enqueue(request).jobId,a.jobId);
  assert.throws(() => queue.enqueue({...request,prompt:'different'}),/conflict/);
  const b = queue.enqueue({...request,idempotencyKey:'two'});
  assert.throws(() => queue.move(queue.jobs[0],'completed'),/illegal_transition/);
  assert.throws(() => queue.enqueue({...request,idempotencyKey:'three',parentJobId:a.jobId}),/invalid_parent/);
  assert.equal((await queue.call('gemini_cancel',{jobId:b.jobId})).state,'cancelled');
  await queue.running;
  const child = queue.enqueue({...request,idempotencyKey:'three',parentJobId:a.jobId});
  await queue.running;
  assert.equal(child.conversationId,a.conversationId);
  assert.deepEqual(calls,[1,2]);
  assert.equal(queue.jobs[1].prompt,undefined);
  assert.throws(() => queue.enqueue({...request,idempotencyKey:'four',parentJobId:a.jobId}),/invalid_parent/);
  assert.throws(() => queue.enqueue({...request,idempotencyKey:'four',parentJobId:child.jobId,conversationId:b.conversationId}),/invalid_parent/);
  assert.deepEqual((await queue.call('gemini_read',{conversationId:a.conversationId})).turns.map(j=>j.answer),['reply 1','reply 2']);
});

test('restart recovers preparing, reconciles submitted without sending and quarantines uncertain states',async t => {
  const {queue,options,calls} = setup(t);
  queue.start = () => {};
  for (const state of ['submitted','submitting','downloading','verifying','preparing','queued']) {
    queue.enqueue({...request,idempotencyKey:state});
    const j = queue.jobs.at(-1);
    for (const step of ['preparing','submitting','submitted','downloading','verifying']) {
      if (j.state === state) break;
      queue.move(j,step,step === 'submitted' ? {remote:'synthetic'} : {});
    }
  }
  await queue.close();
  const q = new GeminiQueue(options);
  try {
    q.start();
    await q.running;
    assert.deepEqual(q.jobs.map(j=>j.state),['completed','unknown','unknown','unknown','completed','completed']);
    assert.deepEqual(calls,[1,1]);
    assert.equal(q.enqueue({...request,idempotencyKey:'submitting'}).state,'unknown');
  } finally { await q.close(); }
});

test('preparation failure, lost acknowledgement and partial downloads are never published',async t => {
  const {queue,adapter} = setup(t);
  const fail = () => { throw Error('private failure detail'); };
  let releases = 0;
  adapter.release = async () => { releases++; };
  adapter.prepare = fail;
  queue.enqueue(request);
  await queue.running;
  assert.equal(queue.jobs[0].dispatchNotStarted,true);
  adapter.prepare = () => {};
  const submit = adapter.submit;
  adapter.submit = fail;
  queue.enqueue({...request,idempotencyKey:'after'});
  await queue.running;
  assert.equal(queue.jobs[1].state,'unknown');
  adapter.submit = submit;
  adapter.download = (_,file) => { fs.writeFileSync(file,'partial'); fail(); };
  queue.enqueue({...request,idempotencyKey:'download',kind:'image'});
  await queue.running;
  assert.equal(queue.jobs[2].artifact,undefined);
  assert.equal(releases,3);
  assert.doesNotMatch(JSON.stringify(queue.jobs),/private failure detail|synthetic example/);
});

function fixture(file,format) {
  const source = ['-f','lavfi','-i'];
  const picture = [...source,'color=size=32x24:rate=10:duration=0.5'];
  const audio = [...source,'anullsrc=r=44100:cl=mono:d=0.5'];
  const params = ['original','jpeg'].includes(format) ? [...picture,'-frames:v','1','-c:v',format === 'jpeg' ? 'mjpeg' : 'png','-f','image2'] :
    format === 'mp3' ? [...audio,'-c:a','libmp3lame','-f','mp3'] :
    [...(format === 'audioOnly' ? [] : picture),...audio,'-c:v','mpeg4','-c:a','aac','-f','mp4'];
  execFileSync('ffmpeg',['-nostdin','-loglevel','error',...params,file],{windowsHide:true});
}

test('real decoders verify formats and streams, no overwrite, rejects empty, truncated and audio-only MP4',async t => {
  const {options} = setup(t);
  const directory = destination(options.root,'samples');
  for (const format of ['original','mp3','mp4']) {
    const file = join(directory,format+'.part');
    fixture(file,format);
    const job = {directory,jobId:format,format};
    const result = await publish(file,job);
    assert.ok(result.bytes && result.sha256.length === 64);
    if (format !== 'mp3') assert.equal(result.width,32);
    if (format !== 'original') assert.equal(result.sampleRate,44100);
    fs.copyFileSync(result.path,file);
    await assert.rejects(publish(file,job),/artifact_invalid/);
    fs.truncateSync(file,20);
    await assert.rejects(publish(file,{...job,jobId:'bad'}),/artifact_invalid/);
  }
  const jpeg = join(directory,'camera.part');
  fixture(jpeg,'jpeg');
  const photo = await publish(jpeg,{directory,jobId:'camera',format:'original'});
  assert.equal(photo.format,'jpg');
  assert.equal(photo.codec,'mjpeg');
  const file = join(directory,'invalid.part');
  fixture(file,'audioOnly');
  for (const data of [undefined,'','fake.mp4']) {
    if (data !== undefined) fs.writeFileSync(file,data);
    await assert.rejects(publish(file,{directory,jobId:'invalid',format:'mp4'}),/artifact_invalid/);
  }
});

test('three real stdio clients share authenticated HTTP queue without chat identity',async t => {
  const {queue,dir,adapter,calls} = setup(t);
  const root = fileURLToPath(new URL('../..',import.meta.url));
  fs.cpSync(join(root,'src'),join(dir,'src'),{recursive:true});
  fs.cpSync(join(root,'node_modules','ws'),join(dir,'node_modules','ws'),{recursive:true});
  adapter.download = (_,file) => fixture(file,'original');
  const running = await startRouter({directory:join(dir,'runtime','router'),port:0,backendRequest:async()=>({}),gemini:queue});
  try {
    for (const app of ['codex','claude','antigravity']) {
      const child = spawn(process.execPath,[join(dir,'src/mcp/peer-client.mjs'),'--app',app],{cwd:dir,windowsHide:true});
      const lines = createInterface({input:child.stdout});
      const invoke = async (method,params) => {
        const response = once(lines,'line',{signal:AbortSignal.timeout(10000)});
        child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n');
        return JSON.parse((await response)[0]).result;
      };
      const call = async (name,args) => JSON.parse((await invoke('tools/call',{name,arguments:args})).content[0].text);
      try {
        await invoke('initialize',{clientInfo:{name:app}});
        const tools = (await invoke('tools/list',{})).tools.filter(t=>t.name.startsWith('gemini_'));
        assert.equal(tools.length,6);
        assert.ok(tools.every(t=>t.inputSchema.additionalProperties === false));
        const args = {...request,kind:'image',idempotencyKey:app};
        const first = await call('gemini_generate',args);
        await queue.running;
        const result = await call('gemini_job',{jobId:first.jobId});
        assert.equal(result.state,'completed',JSON.stringify(result.error));
        assert.ok(fs.existsSync(result.artifact.path));
        const second = await call('gemini_generate',{...args,parentJobId:first.jobId,idempotencyKey:app+'2'});
        assert.equal(second.turn,2);
        await queue.running;
        assert.equal((await call('gemini_read',{conversationId:first.conversationId})).turns.length,2);
        assert.equal((await call('gemini_generate',{...args,prompt:'conflict'})).error.code,'idempotency_conflict');
      } finally {
        lines.close();
        child.stdin.end();
        if (child.exitCode === null) await once(child,'exit');
      }
    }
    assert.deepEqual(calls,[1,2,1,2,1,2]);
  } finally { await running.close(); }
});

test('independent worker process cannot claim a live queue and can claim it after shutdown',async t => {
  const {dir} = setup(t);
  const service = new URL('../../src/adapters/gemini/gemini-service.mjs',import.meta.url).href;
  const code = 'import {geminiService} from '+JSON.stringify(service)+';'+
    'const s=geminiService(true);try { await s.call("gemini_conversations",{});console.log("owned"); }'+
    'catch(e){console.log(e.code)}finally{await s.close()}';
  const file = join(dir,'worker.mjs');
  fs.writeFileSync(file,code);
  const env = {...process.env,LOCALAPPDATA:dir,DAB_GEMINI_OUTPUT:join(dir,'artifacts')};
  const opts = {env,encoding:'utf8',windowsHide:true,timeout:15000,stdio:['ignore','pipe','pipe']};
  const claim = () => execFileSync(process.execPath,[file],opts).trim();
  const owner = new GeminiQueue({directory:join(dir,'DAB-Gemini-V8','queue'),root:env.DAB_GEMINI_OUTPUT,adapter:{}});
  try { assert.equal(claim(),'queue_unavailable'); }
  finally { await owner.close(); }
  assert.equal(claim(),'owned');
});

test('a modified parent file prevents dispatch',async t => {
  const {queue,adapter,calls} = setup(t);
  adapter.download = (_,file) => fixture(file,'original');
  const media = {...request,kind:'image'};
  const job = queue.enqueue(media);
  await queue.running;
  const {artifact} = await queue.call('gemini_job',{jobId:job.jobId});
  fs.writeFileSync(artifact.path,Buffer.alloc(artifact.bytes));
  queue.enqueue({...media,idempotencyKey:'next',parentJobId:job.jobId});
  await queue.running;
  assert.equal(queue.jobs[1].code,'artifact_invalid');
  assert.deepEqual(calls,[1]);
});

test('read-only recovery reattaches after lost connection and requires a stable response',async () => {
  const adapter = new GeminiDesktop();
  const job = {remote:'synthetic',turn:2};
  let connects = 0, reads = 0;
  adapter.connect = async () => { connects++; };
  adapter.evaluate = async expr => {
    assert.equal(expr,'location.pathname');
    return '/app/synthetic';
  };
  adapter.invoke = async method => {
    assert.equal(method,'inspectTurn');
    if (++reads === 1) throw Error('disconnected');
    return {...job,answer:'ok https://example.invalid/synthetic'};
  };
  const result = await adapter.wait(job);
  assert.equal(result.answer,'ok [redacted]');
  assert.equal(connects,2);
  assert.equal(reads,3);
});

test('no generation when animation frames do not advance, lease released before next job',async t => {
  const {queue,adapter,calls} = setup(t);
  const order = [];
  adapter.prepare = async () => {
    order.push('prepare');
    if (order.length === 1) throw Object.assign(Error('render_unavailable'),{code:'render_unavailable'});
  };
  adapter.release = async () => { await Promise.resolve(); order.push('release'); };
  queue.enqueue(request);
  queue.enqueue({...request,idempotencyKey:'next'});
  await queue.running;
  assert.equal(queue.jobs[0].code,'render_unavailable');
  assert.equal(queue.jobs[0].dispatchNotStarted,true);
  assert.equal(queue.jobs[1].state,'completed');
  assert.deepEqual(calls,[1]);
  assert.deepEqual(order,['prepare','release','prepare','release']);
});
