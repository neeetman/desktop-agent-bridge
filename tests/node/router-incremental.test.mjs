import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PeerRouter, startRouter } from '../../src/mcp/peer-router.mjs';
import { RemotePeers } from '../../src/mcp/remote-peers.mjs';
import { RouterStateStore, loadRouterState } from '../../src/mcp/router-state-store.mjs';

function fixture(t, replace = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-delta-'));
  const file = path.join(dir, 'state.json');
  const state = {
    version: 1, token: 'fixture-only', messages: {}, jobs: {}, keys: {}, decisions: {},
    callbackCursors: {claude: 7}, relay: {commands: {}, seen: {}},
  };
  for (const id of ['first', 'second', 'third']) {
    state.messages[id] = {id, text: 'fixture ' + id, status: 'delivered', consumption: {status: 'unconfirmed'}};
    state.jobs[id] = {id, status: 'delivered', receipt: {attempt: 1}};
    state.keys['sender:' + id] = {id, fingerprint: 'original ' + id};
  }
  const store = new RouterStateStore({file, state, incremental: true, retryMs: 10, replace, log() {}});
  t.after(async () => {
    store.close();
    await store.writing;
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const published = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const delta = () => {
    const value = published();
    assert.equal(value.routerDelta, 1);
    assert.match(value.base, /^[0-9a-f]{32}$/);
    assert.match(value.sha256, /^[0-9a-f]{64}$/);
    for (const table of ['messages', 'jobs', 'keys']) assert.equal(value.state[table], null);
    return value;
  };
  const baseFile = () => path.join(dir, 'state.base-' + delta().base + '.json');
  const verify = expected => {
    const restored = loadRouterState(file);
    assert.deepEqual(restored, expected);
    // The queue, outbox and cursors depend on insertion order.
    for (const table of ['messages', 'jobs', 'keys'])
      assert.deepEqual(Object.keys(restored[table]), Object.keys(expected[table]));
  };
  return {dir, file, state, store, published, delta, baseFile, verify};
}

const emptyChanges = {messages: {}, jobs: {}, keys: {}};
const refusal = () => Object.assign(new Error('synthetic replace refusal'), {code: 'EPERM'});

test('auto switches at 512 keys, checkpoints large UTF-8 changes and retires deleted base rows', async t => {
  const {state, store, published, baseFile, delta, verify} = fixture(t);
  store.incremental = 'auto';
  while (Object.keys(state.keys).length < 511) {
    const id = 'k' + Object.keys(state.keys).length;
    state.keys[id] = {id};
  }
  assert.equal(await store.save(), true);
  assert.equal(published().routerDelta, undefined);
  state.keys.threshold = {id:'threshold'};
  assert.equal(await store.save(), true);
  const first = baseFile();
  state.messages.first.text = '文件'.repeat(180000);
  assert.equal(await store.save(), true);
  assert.deepEqual(delta().changes, emptyChanges);
  const second = baseFile();
  assert.notEqual(first, second);
  assert.equal(fs.existsSync(first), false);
  verify(state);
  delete state.messages.first;
  delete state.jobs.first;
  assert.equal(await store.save(), true);
  assert.equal(fs.existsSync(second), false);
  verify(state);
});

test('a missing manifest or incomplete metadata cannot initialize an empty Router over history', async t => {
  const {state, dir, file, store, published, baseFile, verify} = fixture(t);
  assert.equal(await store.save(), true);
  const head = published(), base = baseFile();
  fs.unlinkSync(file);
  assert.throws(() => new PeerRouter({directory:dir}), {code:'STATE_JSON_INVALID'});
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(base), true);
  fs.writeFileSync(file, JSON.stringify({...head,state:{...head.state,token:null}}));
  assert.throws(() => loadRouterState(file), {code:'STATE_JSON_INVALID'});
  fs.writeFileSync(file, JSON.stringify(head));
  verify(state);
});

test('incremental snapshots recover in-place mutations, reversions and receipts without changing the base', async t => {
  const {file, state, store, delta, baseFile, verify} = fixture(t);
  fs.writeFileSync(file, JSON.stringify(state));
  verify(state); // existing single-file installations
  assert.equal(await store.save(), true);
  const initial = delta(), fileName = baseFile(), bytes = fs.readFileSync(fileName);
  const original = structuredClone(state);
  state.messages.first.consumption.status = 'acknowledged';
  state.messages.first.consumption.turnId = 'turn-1';
  state.jobs.first.receipt.attempt++;
  state.keys['sender:first'].fingerprint = 'changed 🧩';
  state.callbackCursors.claude++;
  state.relay.seen.envelope = 1234;
  state.relay.commands.cmd = {status: 'started'};
  assert.equal(await store.save(), true);
  verify(state);
  const changed = delta();
  assert.equal(changed.base, initial.base);
  assert.deepEqual(changed.changes, {
    messages: {first: state.messages.first}, jobs: {first: state.jobs.first},
    keys: {'sender:first': state.keys['sender:first']},
  });
  state.messages.first.consumption.status = 'unconfirmed';
  delete state.messages.first.consumption.turnId;
  state.jobs.first.receipt.attempt--;
  state.keys['sender:first'].fingerprint = original.keys['sender:first'].fingerprint;
  state.relay.commands.cmd.status = 'done';
  assert.equal(await store.save(), true);
  verify(state);
  assert.deepEqual(delta().changes, emptyChanges);
  assert.equal(baseFile(), fileName);
  assert.deepEqual(fs.readFileSync(fileName), bytes);
});

test('delta-only rows can disappear, deletion of base rows and insertion-order changes rebase safely', async t => {
  const {state, store, delta, verify, published} = fixture(t);
  assert.equal(await store.save(), true);
  const base = delta().base;
  state.messages.later = {id: 'later', status: 'queued'};
  state.jobs.later = {id: 'later', status: 'queued'};
  state.keys['sender:later'] = {id: 'later', fingerprint: 'later'};
  assert.equal(await store.save(), true);
  verify(state);
  assert.equal(delta().base, base);
  delete state.messages.later;
  delete state.jobs.later;
  delete state.keys['sender:later'];
  assert.equal(await store.save(), true);
  assert.equal(delta().base, base);
  assert.deepEqual(delta().changes, emptyChanges);
  verify(state);

  delete state.messages.second;
  delete state.jobs.second;
  state.keys['sender:second'] = {id: 'second', deletedAt: '2026-01-01T00:00:00Z', fingerprintSha256: 'a'.repeat(64)};
  assert.equal(await store.save(), true);
  verify(state);
  const afterDeletion = delta().base;
  assert.notEqual(afterDeletion, base);
  const first = state.messages.first;
  delete state.messages.first;
  state.messages.first = first;
  assert.equal(await store.save(), true);
  verify(state);
  assert.notEqual(delta().base, afterDeletion);

  state.messages.first.status = 'consumed';
  assert.equal(await store.save(), true);
  const beforeCheckpoint = delta().base;
  assert.equal(await store.checkpoint(), true);
  assert.notEqual(delta().base, beforeCheckpoint);
  assert.deepEqual(delta().changes, emptyChanges);
  verify(state);
  store.close();
  assert.deepEqual(published(), state, 'even a fully durable delta is flattened at shutdown');
  verify(state);
});

test('recovery rejects altered or missing bases and never rewrites the published generation', async t => {
  const {file, state, store, baseFile, verify} = fixture(t);
  assert.equal(await store.save(), true);
  state.jobs.first.status = 'unknown';
  state.jobs.first.needsLookup = true;
  assert.equal(await store.save(), true);
  const base = baseFile(), bytes = fs.readFileSync(base), committed = fs.readFileSync(file);
  try {
    // A syntactically valid base for the wrong generation is unsafe too.
    fs.appendFileSync(base, '\n');
    assert.throws(() => loadRouterState(file));
    fs.writeFileSync(base, '{');
    assert.throws(() => loadRouterState(file));
    fs.unlinkSync(base);
    assert.throws(() => loadRouterState(file));
    assert.equal(fs.existsSync(base), false);
    assert.deepEqual(fs.readFileSync(file), committed);
  } finally { fs.writeFileSync(base, bytes); }
  verify(state);
});

test('a failed replace keeps the last receipt durable and retries without a new save', {timeout: 10000}, async t => {
  let rejectNext = false;
  const {file, state, store, verify} = fixture(t, {attempts: 1, rename(from, to) {
    if (to === file && rejectNext) { rejectNext = false; throw refusal(); }
    fs.renameSync(from, to);
  }});
  assert.equal(await store.save(), true);
  const prior = structuredClone(state), generation = store.durableGeneration;
  state.messages.first.status = 'unknown';
  state.jobs.first.needsLookup = true;
  rejectNext = true;
  assert.equal(await store.save(), false);
  assert.equal(store.failure.code, 'EPERM');
  assert.equal(store.durableGeneration, generation);
  verify(prior);
  assert.equal(await store.whenDurable(), true);
  assert.equal(store.failure, null);
  assert.equal(store.durableGeneration, generation + 1);
  verify(state);
});

// Block exactly one asynchronous state.json replacement between two attempts.
// A base write is always allowed, so the old manifest must still be recoverable.
function pausedReplace(t) {
  const blocked = Promise.withResolvers(), resume = Promise.withResolvers();
  let refusals = 0;
  const f = fixture(t, {
    attempts: 2,
    rename(from, to) {
      if (to === f.file && refusals > 0) { refusals--; throw refusal(); }
      fs.renameSync(from, to);
    },
    sleep() { blocked.resolve(); return resume.promise; },
  });
  return {...f, pause(n) { refusals = n; }, blocked: blocked.promise, resume: resume.resolve};
}

test('a refused checkpoint cannot publish its candidate base or settle a newer waiter', {timeout: 10000}, async t => {
  const {state, store, delta, verify, pause, blocked, resume} = pausedReplace(t);
  assert.equal(await store.save(), true);
  state.jobs.first.receipt.attempt++;
  assert.equal(await store.save(), true);
  const prior = structuredClone(state), original = delta().base;
  pause(2);
  const pending = store.checkpoint();
  try {
    await blocked;
    verify(prior);
    state.messages.first.consumption.status = 'acknowledged';
    state.jobs.first.receipt.attempt++;
    const newer = store.save();
    resume();
    assert.equal(await pending, false);
    assert.equal(delta().base, original);
    verify(prior);
    assert.equal(await newer, true);
    verify(state);
  } finally { resume(); }
});

test('synchronous close wins over an older in-flight replacement and settles both waiters', {timeout: 10000}, async t => {
  const {dir, state, store, verify, published, pause, blocked, resume} = pausedReplace(t);
  assert.equal(await store.save(), true);
  pause(1);
  state.jobs.first.status = 'dispatching';
  const first = store.save();
  try {
    await blocked;
    const writing = store.writing;
    state.jobs.first.status = 'unknown';
    state.jobs.first.needsLookup = true;
    const second = store.save();
    store.close();
    assert.deepEqual(published(), state);
    resume();
    await writing;
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.equal(await store.save(), false);
    store.close();
    assert.deepEqual(published(), state);
    verify(state);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
  } finally { resume(); }
});

test('failed shutdown never discards the base for the last durable generation', async t => {
  let deny = false;
  const {file, state, store, verify} = fixture(t, {attempts: 1, rename(from, to) {
    if (to === file && deny) throw refusal();
    fs.renameSync(from, to);
  }});
  assert.equal(await store.save(), true);
  state.jobs.first.status = 'dispatching';
  assert.equal(await store.save(), true);
  const prior = structuredClone(state);
  state.jobs.first.status = 'delivered';
  deny = true;
  const waiter = store.save();
  store.close();
  assert.equal(await waiter, false);
  assert.equal(await store.save(), false);
  verify(prior);
});

test('send and its duplicate cannot report acceptance before the queued message is durable', {timeout: 15000}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-delta-send-'));
  const directory = path.join(root, 'router'), file = path.join(directory, 'state.json');
  let unavailable = false, running;
  t.after(async () => {
    unavailable = false;
    await running?.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  running = await startRouter({
    directory, port: 0, delegationPath: path.join(root, 'none.json'), gemini: {},
    backendRequest: async () => ({thread: {status: {type: 'idle'}}, turns: []}),
    storeOptions: {incremental: true, retryMs: 50, log() {}, replace: {
      attempts: 1,
      rename(from, to) {
        if (to === file && unavailable) throw refusal();
        fs.renameSync(from, to);
      },
    }},
  });
  const {router, server} = running;
  router.tick = async () => {};
  clearInterval(router.callbackTimer);
  const body = JSON.stringify({
    from: {app: 'codex', threadId: 'sender'}, to: {app: 'claude', threadId: 'receiver'},
    text: 'fixture', messageId: 'send-once',
  });
  const send = async () => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/send`, {
      method: 'POST', body, signal: AbortSignal.timeout(4000),
      headers: {Authorization: `Bearer ${router.state.token}`, 'Content-Type': 'application/json'},
    });
    return {status: response.status, data: await response.json()};
  };

  // Keep state.json unavailable through the duplicate. Its idempotency lookup
  // returns the existing in-memory message without scheduling another save.
  unavailable = true;
  for (let i = 0; i < 2; i++) {
    const {status, data} = await send();
    assert.equal(status, 503);
    assert.equal(data.code, 'STATE_NOT_DURABLE');
    assert.equal(Object.hasOwn(data, 'dispatchNotStarted'), false);
    assert.equal(router.store.pending, true);
    assert.deepEqual(loadRouterState(file).messages, {});
  }
  const [id] = Object.keys(router.state.messages);
  assert.ok(id);
  const native = await fetch(`http://127.0.0.1:${server.address().port}/v1/native`, {
    method:'POST', headers:{Authorization:`Bearer ${router.state.token}`, 'Content-Type':'application/json'},
    body:JSON.stringify({app:'claude',route:'/v1/threads'}),
  });
  assert.equal(native.status,200);
  await native.json();
  unavailable = false;
  assert.equal(await router.store.whenDurable(), true);
  const {status, data} = await send();
  assert.equal(status, 202);
  assert.equal(data.id, id);
  const saved = loadRouterState(file);
  assert.deepEqual(Object.keys(saved.messages), [id]);
  assert.deepEqual(Object.keys(saved.jobs), [id]);
  assert.equal(saved.keys['codex:sender:send-once'].id, id);
});

test('a remote command with an unsaved start cannot run or replay after recovery', {timeout: 10000}, async t => {
  let refuse = false, calls = 0;
  const {dir, file, state, store} = fixture(t, {attempts: 1, rename(from, to) {
    if (to === file && refuse) { refuse = false; throw refusal(); }
    fs.renameSync(from, to);
  }});
  const router = {directory: dir, state, store, save: () => store.save()};
  const remote = new RemotePeers(router, {relayDirectory: path.join(dir, 'relay')});
  remote.runAction = async () => { calls++; };
  const command = {id: 'once', action: 'link.pause', expiresAt: Date.now() + 60000};
  assert.equal(await store.save(), true);
  refuse = true;
  await assert.rejects(remote.executeCommand(command, 'fixture'), {code: 'STATE_NOT_DURABLE'});
  assert.equal(calls, 0);
  assert.deepEqual(loadRouterState(file).relay.commands, {});
  assert.equal(await store.whenDurable(), true);
  assert.equal(loadRouterState(file).relay.commands.once.status, 'started');
  const repeated = await remote.executeCommand(command, 'fixture');
  assert.equal(repeated.outcome, 'unknown');
  assert.equal(repeated.error.code, 'OUTCOME_UNKNOWN');
  assert.equal(calls, 0);
});
