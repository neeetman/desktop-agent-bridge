import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PeerRouter, startRouter } from '../../src/mcp/peer-router.mjs';
import { COLD_AFTER_MS, RouterStateStore, loadRouterState } from '../../src/mcp/router-state-store.mjs';

const refusal = code => Object.assign(new Error(code), { code });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const OLD = new Date(Date.now() - COLD_AFTER_MS - 3600000).toISOString();

function message(id, overrides = {}) {
  return {
    id, callerId: null, explicitTtl: false, kind: 'message',
    from: { app: 'codex', threadId: 'sender' }, to: { app: 'claude', threadId: 'recipient' },
    text: `synthetic body ${id} `.repeat(40), expectReply: false, replyTo: null, decisionId: null,
    status: 'completed', createdAt: OLD, expiresAt: 0, taskVersion: null, sourceTurnId: null, receipt: null,
    consumption: { status: 'unconfirmed', turnId: null }, protocolVersion: 2, ...overrides,
  };
}

// A router state with `count` finished messages from more than a day ago plus `hot` recent ones.
function largeState(count, hot = 0) {
  const state = { version: 1, token: crypto.randomBytes(32).toString('hex'), messages: {}, jobs: {}, decisions: {}, keys: {} };
  for (let i = 0; i < count + hot; i++) {
    const id = crypto.randomUUID(), recent = i >= count;
    state.messages[id] = message(id, recent ? { createdAt: new Date().toISOString(), status: 'delivered' } : {});
    state.jobs[id] = { id, status: recent ? 'delivered' : 'completed', taskId: `task-${i}`, prompt: `[bridge] ${'prompt '.repeat(60)}` };
    state.keys[`codex:sender:k${i}`] = { id, fingerprint: `{"n":${i}}` };
  }
  return state;
}

test('large state: /health answers well within the supervisor budget while saves hit EPERM retries', { timeout: 120000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'router-large-'));
  const COUNT = 30000, HOT = 500;
  const state = largeState(COUNT, HOT);
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify(state));
  const hotIds = Object.keys(state.messages).slice(COUNT);
  const original = fs.renameSync;
  let renames = 0, refused = 0;
  // Every state.json replacement is refused four times before it goes through, the way a
  // reader or Defender holding the file makes Windows answer EPERM.
  fs.renameSync = (from, to) => {
    if (path.basename(to) === 'state.json' && ++renames % 5 !== 0) { refused++; throw refusal('EPERM'); }
    return original(from, to);
  };
  let running;
  try {
    running = await startRouter({ directory, port: 0, backendRequest: async () => ({}), delegationPath: path.join(directory, 'none.json') });
    running.router.tick = async () => {};
    const { router } = running, url = `http://127.0.0.1:${running.server.address().port}/health`;
    let done = false;
    const latencies = [];
    const poll = (async () => {
      while (!done) {
        const started = performance.now();
        const response = await fetch(url, { headers: { Authorization: `Bearer ${router.state.token}` }, signal: AbortSignal.timeout(2500) });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).messages, COUNT + HOT);
        latencies.push(performance.now() - started);
        await sleep(10);
      }
    })();
    // A busy router: hot messages change and save many times a second for ~3 seconds.
    for (let round = 0; round < 60; round++) {
      for (const id of hotIds.slice(round * 8, round * 8 + 8)) { router.state.jobs[id].status = 'completed'; router.state.messages[id].status = 'completed'; router.save(); }
      await sleep(50);
    }
    assert.equal(await router.save(), true);
    done = true; await poll;
    const worst = Math.max(...latencies);
    t.diagnostic(`health requests: ${latencies.length}, worst ${worst.toFixed(0)} ms, refused renames ${refused}`);
    assert.ok(latencies.length >= 20, 'health was polled throughout the saves');
    assert.ok(refused >= 8, 'saves really went through EPERM retries');
    assert.ok(worst < 2500, `worst /health latency ${worst} ms`);
    const saved = loadRouterState(path.join(directory, 'state.json'));
    assert.equal(Object.keys(saved.messages).length, COUNT + HOT);
    assert.equal(saved.token, router.state.token);
    assert.ok(hotIds.slice(0, 480).every(id => saved.jobs[id].status === 'completed' && saved.messages[id].status === 'completed'));
    assert.deepEqual(fs.readdirSync(directory).filter(name => name.endsWith('.tmp')), []);
  } finally {
    fs.renameSync = original;
    if (running) await running.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('serialized state matches JSON.stringify and old finished local messages are frozen and cached', () => {
  const state = largeState(3, 1);
  const [cold, , , hot] = Object.keys(state.messages);
  const reply = crypto.randomUUID(), relayed = crypto.randomUUID(), waiting = crypto.randomUUID();
  state.messages[reply] = message(reply, { expectReply: true, status: 'completed' }); state.jobs[reply] = { id: reply, status: 'completed' };
  state.messages[relayed] = message(relayed, { to: { node: 'n_aaaaaaaaaaaaaaaaaaaaaaaaaa', app: 'claude', threadId: 'x' } }); state.jobs[relayed] = { id: relayed, status: 'completed', relay: true };
  state.messages[waiting] = message(waiting, { status: 'queued' }); state.jobs[waiting] = { id: waiting, status: 'queued' };
  const store = new RouterStateStore({ file: path.join(os.tmpdir(), 'unused.json'), state });
  assert.equal(store.coolDown(), 3);
  assert.ok(Object.isFrozen(state.keys['codex:sender:k0']));
  assert.equal(Object.isFrozen(state.keys['codex:sender:k3']),false);
  assert.ok(Object.isFrozen(state.messages[cold]) && Object.isFrozen(state.jobs[cold]) && Object.isFrozen(state.messages[cold].consumption));
  for (const id of [hot, reply, relayed, waiting]) assert.equal(Object.isFrozen(state.messages[id]), false, id);
  assert.equal(store.serialize(), JSON.stringify(state) + '\n');
  // Mutating a frozen record fails loudly instead of being dropped from the next save.
  assert.throws(() => { state.messages[cold].archivedAt = 'now'; }, TypeError);
  const order = Object.keys(state.messages);
  const thawed = store.thaw(cold);
  thawed.archivedAt = 'now'; state.jobs[cold].note = 'changed';
  assert.deepEqual(Object.keys(state.messages), order);
  assert.equal(store.serialize(), JSON.stringify(state) + '\n');
  assert.equal(JSON.parse(store.serialize()).messages[cold].archivedAt, 'now');
});

test('chunked router snapshot preserves UTF-8 bytes across large keys, cold and hot rows, and omitted values', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'router-chunks-'));
  const file = path.join(directory, 'state.json');
  const state = largeState(2, 2);
  const [cold, , hot] = Object.keys(state.messages);
  const text = '消息 📦🧪 "引号" \\ \n'.repeat(12000);
  state.messages[cold].text = text;
  state.jobs[hot].prompt = text;
  state.messages[hot].extra = undefined;
  state.extra = undefined;
  state.relay = { values: [undefined, '缓存 🧩', null] };
  for (let n = 0; n < 512; n++)
    state.keys['键🔑' + n] = { id: hot, fingerprint: '指纹🦋'.repeat(200), omitted: undefined };
  state.keys.missing = undefined;
  const store = new RouterStateStore({ file, state });
  try {
    assert.equal(store.coolDown(), 2);
    assert.equal(Object.isFrozen(state.jobs[cold]), true);
    assert.equal(Object.isFrozen(state.jobs[hot]), false);
    const expected = Buffer.from(JSON.stringify(state) + '\n', 'utf8');
    const chunks = store.serializeChunks();
    assert.ok(Array.isArray(chunks) && chunks.length > 1);
    assert.ok(chunks.every(chunk => typeof chunk === 'string'));
    assert.ok(Buffer.concat(chunks.map(chunk => Buffer.from(chunk, 'utf8'))).equals(expected),
      'encoding each chunk independently must preserve surrogate pairs');
    assert.ok(Buffer.from(store.serialize(), 'utf8').equals(expected));
    assert.equal(await store.save(), true);
    assert.ok(fs.readFileSync(file).equals(expected), 'the published file must match JSON.stringify byte for byte');
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('chunked router snapshot isolates an in-flight save from later mutations of live rows', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'router-snapshot-'));
  const file = path.join(directory, 'state.json');
  const state = largeState(1, 1);
  const [, hot] = Object.keys(state.messages);
  state.keys['codex:sender:k1'].fingerprint = '快照🌏'.repeat(100000);
  const expected = Buffer.from(JSON.stringify(state) + '\n', 'utf8');
  const store = new RouterStateStore({ file, state });
  try {
    const capture = store.serializeChunks.bind(store);
    let captures = 0;
    store.serializeChunks = () => {
      const chunks = capture();
      if (++captures === 1) {
        state.messages[hot].consumption.status = 'acknowledged';
        state.jobs[hot].status = 'completed';
        state.keys['codex:sender:k1'].fingerprint = 'changed';
        state.keys.added = { id: hot, fingerprint: 'later' };
      }
      return chunks;
    };
    assert.equal(await store.save(), true);
    assert.equal(captures, 1, 'save must take one synchronous snapshot before writing');
    assert.ok(fs.readFileSync(file).equals(expected), 'the first generation contains only pre-mutation values');
    const changed = Buffer.from(JSON.stringify(state) + '\n', 'utf8');
    assert.ok(!changed.equals(expected));
    assert.equal(await store.save(), true);
    assert.ok(fs.readFileSync(file).equals(changed), 'the next save publishes the changed generation');
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('acknowledging, archiving, replying to and deleting frozen messages persists across a restart', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'router-cold-'));
  const state = largeState(4);
  const [ackId, archiveId, replyId, deleteId] = Object.keys(state.messages);
  state.messages[ackId].status = 'delivered';
  Object.assign(state.messages[replyId], { expectReply: true, replyMessageId: null, status: 'expired' });
  state.jobs[replyId].status = 'expired';
  state.messages[deleteId].status = 'consumed';
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify(state));
  const backendRequest = async () => ({ thread: { status: { type: 'idle' } }, turns: [] });
  const router = new PeerRouter({ directory, backendRequest, pollMs: 1e9, delegationPath: path.join(directory, 'none.json') });
  router.tick = async () => {};
  let restored;
  try {
    for (const id of [ackId, archiveId, deleteId]) assert.ok(Object.isFrozen(router.state.messages[id]), id);
    const recipient = { app: 'claude', threadId: 'recipient' };
    await router.acknowledge({ from: recipient, messageId: ackId });
    router.archiveMessages({ from: recipient, messageIds: [archiveId], reason: 'done' });
    // A late reply to an expired request is allowed and still works on a cold record.
    await router.reply({ from: recipient, messageId: replyId, text: 'late answer' });
    assert.equal(router.deleteMessages({ messageIds: [deleteId], apply: true }).deleted, 1);
    assert.equal(await router.save(), true);
    router.close();
    restored = new PeerRouter({ directory, backendRequest, pollMs: 1e9, delegationPath: path.join(directory, 'none.json') });
    restored.tick = async () => {};
    const rows = restored.state.messages;
    assert.equal(rows[ackId].consumption.status, 'acknowledged'); assert.equal(rows[ackId].status, 'consumed');
    assert.equal(rows[archiveId].archiveReason, 'done');
    assert.equal(rows[replyId].status, 'replied'); assert.equal(rows[rows[replyId].replyMessageId].text, 'late answer');
    assert.equal(rows[deleteId], undefined);
    assert.ok(restored.state.keys['codex:sender:k3'].deletedAt, 'a deleted message keeps its tombstone key');
  } finally {
    router.close(); restored?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a dispatch whose write-ahead record cannot be saved is postponed and nothing is posted', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'router-wal-'));
  const posts = [];
  const backendRequest = async (app, route, method) => {
    if (method === 'POST') { posts.push(route); return { id: 'task-1', status: 'running' }; }
    if (route.endsWith('/settings')) return { settings: {} };
    return { thread: { status: { type: 'idle' } }, turns: [] };
  };
  const router = new PeerRouter({ directory, backendRequest, pollMs: 1e9, delegationPath: path.join(directory, 'none.json'), storeOptions: { retryMs: 5, replace: { attempts: 2, sleep: async () => {} } } });
  const tick = router.tick.bind(router); router.tick = async () => {};
  const original = fs.renameSync;
  try {
    const sent = await router.send({ from: { app: 'codex', threadId: 'c' }, to: { app: 'claude', threadId: 'a' }, text: 'hello', messageId: 'once' });
    assert.equal(await router.save(), true);
    fs.renameSync = () => { throw refusal('EPERM'); };
    await tick();
    assert.deepEqual(posts, []);
    assert.equal(router.state.jobs[sent.id].status, 'queued');
    assert.equal(router.state.jobs[sent.id].lastErrorCode, 'STATE_NOT_DURABLE');
    fs.renameSync = original;
    await tick();
    assert.equal(posts.length, 1);
    assert.equal(router.state.jobs[sent.id].status, 'delivered');
    assert.equal(await router.save(), true);
    // The durable copy never claims a dispatch the router did not record first.
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'state.json'), 'utf8')).jobs[sent.id].status, 'delivered');
  } finally { fs.renameSync = original; router.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});
