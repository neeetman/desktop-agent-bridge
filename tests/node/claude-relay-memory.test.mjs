import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import test from 'node:test';
import { lifecycleWire } from '../../src/adapters/claude/claude-lifecycle.mjs';
import { compactResultFrame } from '../../src/adapters/claude/claude-result-frame.mjs';

test('compact result recognizer accepts only a complete single-field UTF-8 envelope', () => {
  const values = [false,true,null,0,-1,1.25,1e-20,-1e+80,'文字\\\n🙂\b\f\r\t"\0',[],{},
    {result:[{error:true,internal:'nested'},null,1,{},['",}']], 'a"b':{}}];
  for (const value of values) {
    const frame = Buffer.from(JSON.stringify({result:value}));
    assert.equal(compactResultFrame(frame),true);
    for (let i = 0; i < frame.length; i++) assert.equal(compactResultFrame(frame.subarray(0,i)),false);
  }
  for (const text of ['1.', '-', '1e', '1E+', '01', '.1', '0x10', '[1,]', '[,]', '[[1]', 'falsee',
      '{"a":}', '{"key":0,}', 'null,"secret":true', '1,"result":2', '2}{"x":1', '"\\u0xxf"', '"\\!"',
      '"unterminated', '"a\nb"', '"\0"', '"" ""', '[{]}', 'true false']) {
    assert.equal(compactResultFrame(Buffer.from('{"result":'+text+'}')),false,text);
  }
  assert.equal(compactResultFrame(Buffer.concat([Buffer.from('{"result":"'),Buffer.from([255]),Buffer.from('"}')])),false);
});

test('fast relay reads avoid decoding large strings, project other frames and count only size failures', async t => {
  const readStats={compact:0,wireBytes:0,tooLarge:0};
  const read = async bytes => {
    const {socket,pending}=start(t,'native',{relayRead:true,readStats});
    for (let i=0;i<bytes.length;i+=65536) socket.emit('data',bytes.subarray(i,i+65536));
    return pending;
  };
  const data=Buffer.from(JSON.stringify({result:{text:'测试🙂\n'.repeat(100000)}})+'\n');
  assert.ok((await read(data)).equals(data.subarray(0,-1)));
  assert.deepEqual(readStats,{compact:1,wireBytes:data.length,tooLarge:0});
  const deep='['.repeat(200)+'true'+']'.repeat(200);
  const fallback=Buffer.from('{"result":'+deep+',"private":"ignored"}\n');
  assert.equal((await read(fallback)).toString(),'{"result":'+deep+'}');
  const error=Buffer.from('{"result":"ignored","error":"refused","code":"DENIED"}\n');
  await assert.rejects(read(error),{code:'DENIED'});
  const oversized=Buffer.alloc(8*1024*1024+1,32);
  await assert.rejects(read(oversized),/Lifecycle response too large/);
  assert.deepEqual(readStats,{compact:1,wireBytes:data.length+fallback.length+error.length+oversized.length,tooLarge:1});
});

// In-memory only: no desktop, pipe, listener or connection file.
function start(t, method, options = {}) {
  const socket = new EventEmitter();
  socket.setTimeout = ms => { socket.timeout = ms; };
  socket.write = () => {};
  socket.end = () => { socket.ended = true; };
  socket.destroy = error => { if (error) socket.emit('error', error); socket.emit('close'); };
  t.mock.method(fs, 'readFileSync', file => {
    assert.equal(file, 'fixture');
    return '{"token":"fixture"}';
  }, { times: 1 });
  t.mock.method(net, 'connect', pipe => {
    assert.equal(pipe, 'fixture');
    return socket;
  }, { times: 1 });
  const pending = lifecycleWire(method, {pipe: 'fixture', connectionFile: 'fixture', ...options});
  socket.emit('connect');
  return {socket, pending};
}

test('HTTP read relay reuses only validated result envelopes and preserves native errors', async t => {
  const read = async text => {
    const {socket, pending} = start(t, 'native', {relayRead:true});
    socket.emit('data',Buffer.from(text+'\n'));
    const bytes = await pending;
    assert.ok(Buffer.isBuffer(bytes));
    return bytes.toString('utf8');
  };
  const envelope = '{"result":{"text":"文字\\n🙂","rows":[null,true]}}';
  assert.equal(await read(envelope), envelope);
  assert.equal(await read('{"result":"ok","internal":"extra"}'), '{"result":"ok"}');
  assert.equal(await read('{"internal":0}'), '{}');
  assert.equal(await read('{"result":null}'), '{"result":null}');
  await assert.rejects(read('{"result":"unused","error":"refused","code":"REFUSED"}'), {code:'REFUSED'});
  await assert.rejects(read('{"result":}'), SyntaxError);
});

test('fragmented Claude transcripts preserve split UTF-8, escaped newlines and exactly one response', async t => {
  const {socket, pending} = start(t, 'native');
  const message = '片段\n🙂'.repeat(100_000);
  const input = Buffer.from(JSON.stringify({result: {messages: [message]}}));
  for (let i = 0; i < input.length; i += 4093) socket.emit('data', input.subarray(i, i + 4093));
  assert.equal(socket.ended, undefined);
  socket.emit('data', Buffer.from('\n{"error":"unused"}\n'));
  assert.equal(socket.listenerCount('data'), 0);
  assert.equal(socket.ended, true);
  assert.equal(socket.timeout, 65000);
  assert.equal((await pending).result.messages[0] === message, true);
});

test('small Claude responses keep their UTF-16 limit, including the newline', async t => {
  const frame = Buffer.from(JSON.stringify({value: '字'.repeat(65536 - '{"value":""}\n'.length)}) + '\n');
  const {socket, pending} = start(t, 'status');
  assert.equal(socket.timeout, 5000);
  socket.emit('data', frame);
  assert.equal((await pending).value.length, 65536 - '{"value":""}\n'.length);

  const extra = start(t, 'identity');
  extra.socket.emit('data', Buffer.from(' '));
  extra.socket.emit('data', frame);
  await assert.rejects(extra.pending, /Lifecycle response too large/);
});

test('Claude checks character limits across chunks only after UTF-8 bytes cross the budget', async t => {
  const text = '🧩字'.repeat(19000);
  const frame = Buffer.from(JSON.stringify({result:text})+'\n');
  assert.ok(frame.length>65536);
  for (const extra of [0, 9000]) {
    const {socket,pending}=start(t,'status');
    if (extra) socket.emit('data',Buffer.alloc(extra,32));
    for(let offset=0;offset<frame.length;offset+=997)socket.emit('data',frame.subarray(offset,offset+997));
    if (extra) await assert.rejects(pending,/Lifecycle response too large/);
    else assert.equal((await pending).result,text);
  }
});

test('Claude peer and answer operations retain the large frame bound and unknown-outcome protection', async t => {
  const block = Buffer.alloc(64 * 1024, 32);
  for (const method of ['peer', 'answer']) {
    const {socket, pending} = start(t, method);
    for (let i = 0; i < 128; i++) socket.emit('data', block);
    assert.equal(socket.listenerCount('data'), 1);
    socket.emit('data', Buffer.from('\n'));
    await assert.rejects(pending, e => e.message === 'Lifecycle response too large' &&
      e.neverConnected === undefined && e.dispatchNotStarted === undefined);
    assert.equal(socket.listenerCount('data'), 0);
  }
});

test('partial, malformed and explicit native errors remain distinct', async t => {
  const partial = start(t, 'native');
  partial.socket.emit('data', Buffer.from('{"result":'));
  partial.socket.emit('close');
  await assert.rejects(partial.pending, /operation outcome may be unknown/);

  const malformed = start(t, 'native');
  malformed.socket.emit('data', Buffer.from('{"result":}\n'));
  await assert.rejects(malformed.pending, SyntaxError);

  const refused = start(t, 'native');
  refused.socket.emit('data', Buffer.from('{"error":"Claude app page unavailable"}\n'));
  await assert.rejects(refused.pending, {code: 'APP_WINDOW_UNAVAILABLE', status: 503, dispatchNotStarted: true});
});
