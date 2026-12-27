// Child of memory-compare.py. Only synthetic data and an ephemeral loopback router.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {EventEmitter, once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import {registerHooks} from 'node:module';
import net from 'node:net';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const [kind, snapshot] = process.argv.slice(2);
const here = process.cwd();
assert.ok(path.basename(here).startsWith('dab-memory-') && fs.existsSync('fixture.json'));
const relay = kind !== 'router' && kind !== 'persistence';
const files = relay ? ['adapters/claude/claude-lifecycle.mjs','adapters/claude/claude-file-relay.mjs']
  : ['mcp/peer-router.mjs','mcp/router-state-store.mjs'];
if (relay && !snapshot) files.push('adapters/claude/claude-result-frame.mjs');
if (kind === 'persistence' && !snapshot) files.push('mcp/router-persistence.mjs');
const overrides = new Map(files.map(file=>[new URL('../../src/'+file, import.meta.url).href,
  fs.readFileSync(snapshot ? path.join(snapshot, path.basename(file)) : fileURLToPath(new URL('../../src/'+file, import.meta.url)))]));
const revision = crypto.createHash('sha256');
for (const source of overrides.values()) revision.update(source);
registerHooks({load(url,context,next){
  if (overrides.has(url)) return {format:'module',shortCircuit:true,source:overrides.get(url)};
  return next(url,context);
}});
const digest = crypto.createHash('sha256');
let maxHeap=0;
const checkpoint=()=>{maxHeap=Math.max(maxHeap,process.memoryUsage().heapUsed);};

// An empty marker lets the parent sample WriteTransferCount without counting
// progress messages on stdout. Wait here so the next write cannot race it.
async function boundary(name) {
  const ack = once(process.stdin,'data');
  process.stdin.resume();
  fs.closeSync(fs.openSync(name+'.ready','wx'));
  const [chunk] = await ack;
  process.stdin.pause();
  assert.equal(chunk.toString().trim(),name);
}

// Model the exact changes to be saved, without sending messages, touching a
// native adapter, or adding archive I/O to the persistence measurement.
function mutate(router, phase, i) {
  const {messages,jobs,keys} = router.state;
  if (phase === 'cursors') {
    router.state.callbackCursors = {claude:i+1};
  } else if (phase === 'receipts') {
    const id = 'm'+(i < 4 ? i : 2300+i); // four frozen and four hot rows
    const message = router.mutable(id);
    message.status = 'consumed';
    message.consumption = {status:'acknowledged',turnId:'t'+i,acknowledgedAt:'2020-01-03T00:00:00Z'};
    jobs[id].turnId = 't'+i;
  } else if (phase === 'additions') {
    const callerId = String(2628+i), id = 'm'+callerId;
    messages[id] = {...structuredClone(messages.m2627),id,callerId};
    jobs[id] = {...structuredClone(jobs.m2627),id};
    keys['codex:test-origin:'+callerId] = {id,fingerprint:messages[id].text};
  } else {
    assert.equal(phase,'deletions');
    const n = 2628+i, id = 'm'+n, key = 'codex:test-origin:'+n;
    keys[key] = {id, fingerprintSha256:crypto.createHash('sha256').update(keys[key].fingerprint).digest('hex'),
      deletedAt:'2020-01-04T00:00:00Z'};
    delete messages[id];
    delete jobs[id];
  }
}

async function benchPersistence() {
  const {startRouter,PeerRouter} = await import('../../src/mcp/peer-router.mjs');
  const publishedBytes={startup:0,daily:0,checkpoint:0,shutdown:0};
  let stage='startup';
  const options = {
    directory:path.join(here,'router'), port:0, gemini:{}, delegationPath:path.join(here,'none.json'),
    storeOptions:{replace:{rename(from,to){
      fs.renameSync(from,to);
      if(stage) publishedBytes[stage]+=fs.statSync(to).size;
    }}},
    backendRequest:async()=>{throw Error('Unexpected native request');},
  };
  const inputBytes = fs.statSync(path.join(options.directory,'state.json')).size;
  const running = await startRouter(options);
  const {router} = running;
  for (const timer of [router.timer,router.coolTimer,router.callbackTimer,router.healthTimer]) clearInterval(timer);
  const phases = ['cursors','receipts','additions','deletions'];
  const forcedCheckpoint = typeof router.store.checkpoint === 'function';
  let activeMs, dailyMs = 0, checkpointMs = 0;
  try {
    assert.ok(router.state.token === 'offline-fixture');
    await boundary('started');
    stage='daily';
    for (const phase of phases) {
      const t = performance.now();
      for (let i=0; i<8; i++) {
        mutate(router,phase,i);
        assert.equal(await router.save(),true);
        checkpoint();
      }
      dailyMs += performance.now()-t;
      await boundary(phase);
    }
    // A full-write baseline has already compacted every change.
    stage='checkpoint';
    if (forcedCheckpoint) {
      const t = performance.now();
      assert.equal(await router.store.checkpoint(),true);
      checkpointMs = performance.now()-t;
      checkpoint();
    }
    await boundary('checkpointed');
    activeMs = performance.now()-start;
    await delay(1500);
  } finally { stage='shutdown'; await running.close(); }
  await boundary('stopped');
  stage=null;

  // Verification is outside both the I/O and memory windows. JSON.stringify
  // deliberately preserves property and row order, including idempotency keys.
  const live = JSON.stringify(router.state);
  const stateHash = crypto.createHash('sha256').update(live).digest('hex');
  const restored = {};
  for (const name of ['before-delete','before-merge','router']) {
    const reopened = new PeerRouter({...options,directory:path.join(here,name)});
    try {
      const state = reopened.state;
      assert.equal(state.callbackCursors.claude,8);
      assert.equal(state.messages.m0.consumption.turnId,'t0');
      assert.equal(state.jobs.m2307.turnId,'t7');
      for (let n=2628; n<2636; n++) {
        const id = 'm'+n, key = state.keys['codex:test-origin:'+n];
        if (name === 'before-delete') {
          assert.equal(state.messages[id].id,id);
          assert.equal(state.jobs[id].id,id);
          assert.equal(key.fingerprint,state.messages[id].text);
        } else {
          assert.ok(!state.messages[id] && !state.jobs[id] && key.deletedAt && key.fingerprintSha256);
        }
      }
      const bytes = JSON.stringify(state);
      restored[name] = crypto.createHash('sha256').update(bytes).digest('hex');
      if (name !== 'before-delete') assert.equal(restored[name],stateHash,'Recovered state or ordering changed: '+name);
      digest.update(bytes);
    } finally { reopened.close(); }
  }
  return {inputBytes,saves:32,forcedCheckpoint,activeMs,dailyMs,checkpointMs,publishedBytes,
    dailyWithCheckpointMs:dailyMs+checkpointMs,stateHash,stateBytes:Buffer.byteLength(live),restored};
}

async function benchRouter() {
  const {startRouter} = await import('../../src/mcp/peer-router.mjs');
  const directory=path.join(here,'router');
  const running=await startRouter({directory, port:0, gemini:{}, delegationPath:path.join(here,'none.json'),
    backendRequest:async()=>{throw Error('Unexpected native request');}});
  const {router,server}=running;
  clearInterval(router.callbackTimer); clearInterval(router.healthTimer); clearInterval(router.timer);
  router.remote.tick=()=>{};
  const poll=tag=>new Promise((resolve,reject)=>{
    const headers={authorization:'Bearer '+router.state.token};
    if(tag)headers['If-None-Match']=tag;
    http.get({host:'127.0.0.1',port:server.address().port,path:'/v1/queue',headers},res=>{
      let size=0;
      res.on('data',chunk=>{size+=chunk.length;digest.update(chunk);});
      res.on('error',reject);
      res.on('end',()=>resolve({status:res.statusCode,tag:res.headers.etag,size}));
    }).on('error',reject);
  });
  try {
    const full=await poll();
    assert.ok(full.status===200 && full.tag && full.size>0);
    let tag=full.tag, notModified=0;
    for(let i=1;i<=16;i++){
      router.state.callbackCursors={claude:i};
      if(i===9)router.state.jobs['m2627'].lastError='synthetic update';
      await router.tick();
      assert.equal(await router.save(),true);
      const res=await poll(tag);
      assert.equal(res.status,i===9?200:304);
      if(res.status===304){assert.equal(res.size,0);notModified++;}
      tag=res.tag;
      checkpoint();
      await delay(45);
    }
    const activeMs=performance.now()-start;
    await delay(1500);
    return {saves:16,polls:17,notModified,activeMs};
  } finally { await running.close(); }
}
async function benchRelay() {
  const large=kind==='relay-large', kib=large?9*1024:Number(kind);
  const {lifecycleWire}=await import('../../src/adapters/claude/claude-lifecycle.mjs');
  const frame=fs.readFileSync('wire.bin');
  assert.equal(frame.length,kib*1024);
  const status=large?502:200;
  const expected=large?Buffer.from('{"error":"Lifecycle response too large"}'):frame.subarray(0,-1);
  const relayURL=new URL('../../src/adapters/claude/claude-file-relay.mjs',import.meta.url).href;
  const server=http.createServer();
  // Supply only the test server and synthetic native reader to the relay entry
  // point. Its actual HTTP handler, RPC queue, decoder and response code run.
  globalThis.fixtureHttp={createServer(handler){
    server.on('request',handler);
    return {once:server.once.bind(server),listen(_port,_host,callback){
      server.listen(0,'127.0.0.1',callback);
    }};
  }};
  globalThis.fixtureRead=(method,options)=>{
    assert.equal(method,'native');
    assert.equal(options.payload.nativeMethod,'getTranscriptTail');
    return lifecycleWire(method,{...options,connectionFile:'fixture.json',pipe:'synthetic-only'});
  };
  registerHooks({resolve(specifier,context,next) {
    if(context.parentURL===relayURL){
      if(specifier==='node:http')return {url:'data:text/javascript,export default globalThis.fixtureHttp',shortCircuit:true};
      if(specifier==='./claude-lifecycle.mjs')return {url:'data:text/javascript,export const lifecycle=globalThis.fixtureRead',shortCircuit:true};
    }
    return next(specifier,context);
  }});
  process.argv[2]=here;
  fs.copyFileSync('fixture.json','connection.json');
  const log=console.log;
  try { console.log=()=>{}; await import(relayURL); }
  finally { console.log=log; }
  assert.ok(server.listening);
  // Use actual lifecycle decoding with deterministic 64 KiB reads, no system pipe.
  const chunkBytes=65536, wireBytesPerRequest=8*1024*1024+chunkBytes;
  let rejections=0;
  class Fixture extends EventEmitter {
    setTimeout() {}
    write() {
      for(let pos=0;pos<frame.length;pos+=chunkBytes) {
        this.emit('data',frame.subarray(pos,pos+chunkBytes));
        if(this.destroyed) {
          assert.ok(large);
          assert.equal(pos+chunkBytes,wireBytesPerRequest);
          rejections++;
          break;
        }
      }
    }
    end(){queueMicrotask(()=>this.emit('close'));}
    destroy(error){this.destroyed=true;this.emit('error',error);}
  }
  const connect=net.connect;
  net.connect=pipe=>{assert.equal(pipe,'synthetic-only');const socket=new Fixture();queueMicrotask(()=>socket.emit('connect'));return socket;};
  const iterations=large?5:kib>1024?10:20;
  const address=server.address();
  const request=()=>new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:address.port,path:'/rpc',method:'POST',
      headers:{authorization:'Bearer offline-fixture','content-type':'application/json'}},res=>{
      let offset=0;
      res.on('data',chunk=>{
        assert.ok(chunk.equals(expected.subarray(offset,offset+chunk.length)));
        offset+=chunk.length;
        digest.update(chunk);
      });
      res.on('error',reject);
      res.on('end',()=>{assert.equal(res.statusCode,status);assert.equal(offset,expected.length);resolve();});
    });
    req.on('error',reject);
    req.end(JSON.stringify({method:'getTranscriptTail',args:[]}));
  });
  try {
    for(let i=0;i<iterations;i++){
      await request();
      if(large)assert.equal(rejections,i+1);
      checkpoint();
      await delay(35);
    }
    const activeMs=performance.now()-start;
    await delay(1500);
    return {iterations,kib,activeMs,...large?{status,wireBytesPerRequest}:{}};
  } finally {net.connect=connect;server.close();server.closeAllConnections();}
}
const timeout=setTimeout(()=>process.exit(2),75000);
console.log('ready');
await once(process.stdin,'data');
process.stdin.pause();
const start=performance.now();
const outcome=kind==='persistence'?await benchPersistence():kind==='router'?await benchRouter():await benchRelay();
const ms=performance.now()-start;
clearTimeout(timeout);
console.log(JSON.stringify({revision:revision.digest('hex'),node:process.version,ms,peakCheckpointHeap:maxHeap,
  checksum:digest.digest('hex'),...outcome}));
