import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { startRouter } from '../../src/mcp/peer-router.mjs';

test('cached queue receipts stay redacted and invalidate when either frozen record changes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-frozen-queue-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const running = await startRouter({directory:path.join(root,'router'),port:0,backendRequest:async()=>({})});
  const {router,server} = running;
  try {
    const headers = {Authorization:'Bearer '+router.state.token};
    const poll = () => fetch('http://127.0.0.1:'+server.address().port+'/v1/queue',{headers});
    router.state.messages.cold = {id:'cold',kind:'message',createdAt:'2000-01-01T00:00:00Z',status:'completed',
      from:{app:'codex',threadId:'sender',token:'not-public'},to:{app:'claude',threadId:'receiver'}};
    router.state.jobs.cold = {id:'cold',status:'completed'};
    assert.equal(router.store.coolDown(),1);
    const first = await poll(), bytes = await first.text();
    assert.equal(first.headers.get('etag'),'"'+createHash('sha256').update(bytes).digest('hex')+'"');
    assert.equal(bytes.includes('not-public'),false);
    headers['If-None-Match']=first.headers.get('etag');
    assert.equal((await poll()).status,304);
    router.state.jobs.cold = Object.freeze({id:'cold',status:'failed',error:'new reason'});
    const changed = await poll();
    assert.equal(changed.status,200);
    assert.equal((await changed.json()).messages[0].reason,'new reason');
    headers['If-None-Match']=changed.headers.get('etag');
    router.mutable('cold').archivedAt='later';
    assert.equal((await (await poll()).json()).messages[0].archivedAt,'later');
    delete router.state.messages.cold;
    delete router.state.jobs.cold;
    assert.deepEqual(await (await poll()).json(),{messages:[]});
  } finally { await running.close(); }
});

test('unchanged polls skip the row payload and changes to receipts, reviews or names refresh it', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-queue-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'runtime/router');
  const running = await startRouter({ directory, port: 0, backendRequest: async () => ({}) });
  const { router, server } = running;
  const require = createRequire(import.meta.url);
  const file = require.resolve('../../src/console/console-core.cjs');
  const oldRoot = process.env.DESKTOP_BRIDGE_ROOT;
  try {
    process.env.DESKTOP_BRIDGE_ROOT = root;
    const queue = require(file).handlers.queue;
    const url = 'http://127.0.0.1:' + server.address().port + '/v1/queue';
    const headers = { Authorization: 'Bearer ' + router.state.token };
    const row = id => ({ id, kind: 'message', from: { app: 'codex' }, to: { app: 'claude', node: 'other' } });
    for (const id of ['old', 'latest']) {
      router.state.messages[id] = row(id);
      router.state.jobs[id] = { id, status: 'failed' };
    }
    router.remote.nodes = () => ({ configured: true, nodes: [{nodeId: 'other', name: 'initial'}] });
    const first = await queue();
    assert.deepEqual(first.messages.map(m => m.id), ['latest', 'old']);
    assert.equal(first.messages[0].toNodeName, 'initial');
    assert.match(first.revision.etag, /^"[a-f0-9]{64}"$/);
    const condition = { 'If-None-Match': first.revision.etag };
    assert.equal((await fetch(url, {headers: condition})).status, 401);
    const same = await fetch(url, {headers: {...headers, ...condition}});
    assert.equal(same.status, 304);
    assert.equal(await same.text(), '');
    assert.deepEqual(await queue(first.revision), { unchanged: true });
    assert.deepEqual(await queue(), first, 'a new window always gets its own snapshot');
    router.state.jobs.old.error = 'updated';
    const changed = await queue(first.revision);
    assert.equal(changed.messages[1].reason, 'updated');
    assert.notEqual(first.revision.etag, changed.revision.etag);
    await fs.writeFile(path.join(root, 'runtime/console-reviews.json'), JSON.stringify({
      old: { stage: 'failed', jobStatus: 'failed', reason: 'updated', note: 'confirmed' },
    }));
    const reviewed = await queue(changed.revision);
    assert.equal(reviewed.messages[1].review, 'confirmed');
    assert.deepEqual(await queue(reviewed.revision), { unchanged: true });
    router.remote.nodes = () => ({ configured: true, nodes: [{nodeId: 'other', name: 'renamed'}] });
    delete require.cache[file];
    const renamed = await require(file).handlers.queue(reviewed.revision);
    assert.equal(renamed.messages[0].toNodeName, 'renamed');
    delete router.state.messages.old;
    delete router.state.jobs.old;
    assert.equal((await require(file).handlers.queue(renamed.revision)).messages.length, 1);
  } finally {
    delete require.cache[file];
    if (oldRoot === undefined) delete process.env.DESKTOP_BRIDGE_ROOT;
    else process.env.DESKTOP_BRIDGE_ROOT = oldRoot;
    await running.close();
  }
});

test('renderer keeps rows on 304, refreshes after errors and accepts an older router', async () => {
  const source = await fs.readFile(new URL('../../src/console/renderer.js', import.meta.url), 'utf8');
  const state = {rows: [], queueError: ''};
  const args = [];
  let renders = 0;
  const messages = [{id: 'sample'}], revision = {etag: 'tag', view: 'view'};
  const replies = [{messages, revision}, {unchanged: true}, Error('offline'), {messages}, {messages}];
  const bridge = {queue: async rev => {
    args.push(rev);
    const result = replies.shift();
    if (result instanceof Error) throw result;
    return result;
  }};
  const run = vm.runInNewContext(source.slice(source.indexOf('let fetching ='), source.indexOf('async function desktops()')) + '\nqueue', {
    window: {bridge}, state, errors() {}, render() { renders++; }, tr: (_, text) => text,
  });
  await run();
  await run();
  assert.equal(state.rows, messages);
  assert.equal(renders, 1);
  await run();
  assert.equal(state.queueError, 'offline');
  await run();
  await run();
  assert.equal(state.queueError, '');
  assert.equal(renders, 3);
  assert.deepEqual(args, [undefined, revision, revision, undefined, undefined]);
});
