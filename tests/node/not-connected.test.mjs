import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {deliver,lifecycleWire} from '../../src/adapters/claude/claude-lifecycle.mjs';
import {PipeRpc} from '../../src/adapters/codex/native.mjs';

const pipeName=()=>process.platform==='win32'?`\\\\.\\pipe\\bridge-test-${crypto.randomUUID()}`:path.join(os.tmpdir(),`bridge-${crypto.randomUUID().slice(0,8)}.sock`);
const connection=t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-pipe-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const file=path.join(directory,'connection.json');fs.writeFileSync(file,JSON.stringify({token:'test'}));return file;
};
const unsent={code:'APP_NOT_RUNNING',status:503,dispatchNotStarted:true};

test('a Claude request that never reached the helper is reported as not sent',async t=>{
  const options={pipe:pipeName(),connectionFile:connection(t)};
  await assert.rejects(deliver('peer',options),unsent);
  // Helper replacement reads the plain code to see that no helper is installed.
  await assert.rejects(lifecycleWire('maintenance',options),{code:'ENOENT'});
});

test('a Claude request cut off after connecting keeps an open outcome',async t=>{
  const pipe=pipeName(),server=net.createServer(socket=>{socket.on('error',()=>{});socket.once('data',()=>socket.destroy());});
  await new Promise(resolve=>server.listen(pipe,resolve));t.after(()=>server.close());
  await assert.rejects(deliver('peer',{pipe,connectionFile:connection(t)}),error=>error.dispatchNotStarted===undefined&&error.status===undefined);
});

test('a Codex request is not sent without a connection, and stays open once cut off',async t=>{
  const missing=new PipeRpc(pipeName());missing.on('transportError',()=>{});
  await assert.rejects(missing.request('tools/call'),unsent);
  const pipe=pipeName(),server=net.createServer(socket=>{socket.on('error',()=>{});socket.once('data',()=>socket.destroy());});
  await new Promise(resolve=>server.listen(pipe,resolve));t.after(()=>server.close());
  const rpc=new PipeRpc(pipe);rpc.on('transportError',()=>{});t.after(()=>rpc.close());
  await assert.rejects(rpc.request('tools/call'),error=>error.dispatchNotStarted===undefined);
});
