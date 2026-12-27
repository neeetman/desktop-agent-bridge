import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startBridge } from '../../src/core/bridge.mjs';

const chat = { threadId: 'fixture', hostId: 'local' };
const task = (id, turnId, baselineTurnIds = []) => ({
  ...chat, id, turnId, baselineTurnIds, status: 'running', callbackMode: 'peer',
});
const completed = id => ({
  id, status: 'completed',
  items: [{ type: 'agentMessage', phase: 'final_answer', id: 'answer-' + id, text: 'result of ' + id }],
});

async function waitFor(predicate, description) {
  const deadline = performance.now() + 4000;
  while (!predicate()) {
    if (performance.now() >= deadline) assert.fail('Timed out waiting for ' + description);
    await delay(10);
  }
}

async function startWatch(t, tasks, recent, history) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-claude-watch-'));
  const lookups = [], unexpected = [];
  let bridge, reads = 0;
  t.after(async () => {
    await bridge?.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    assert.deepEqual(unexpected, []);
  });
  fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({
    schemaVersion: 1, token: 'fixture-only', tasks, idempotency: {},
    watches: { 'local:fixture': { ...chat, seen: {}, lastStatus: null } },
  }));
  const tools = {
    provider: 'claude', close() {},
    async call(method, args) {
      if (method !== 'read_thread' || args.threadId !== chat.threadId || args.hostId !== chat.hostId) {
        unexpected.push(method);
        throw new Error('Unexpected native method or address');
      }
      return { thread: { status: { type: 'idle' } }, turns: recent(++reads) };
    },
    async readTrackedTurn(threadId, turnId) {
      lookups.push([threadId, turnId]);
      return history?.();
    },
  };
  bridge = await startBridge({ tools, stateDir, port: 0, pollMs: 20, enableIpc: false });
  return { bridge, tasks: bridge.state.tasks, watch: bridge.state.watches['local:fixture'], reads: () => reads, lookups };
}

test('Claude automatic watch backs off after a recent-page error and an explicit watch resumes it', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { bridge, tasks, watch, reads } = await startWatch(t, { current: task('current', 'current') }, count => {
    if (count === 1) throw new Error('Lifecycle response too large');
    return [completed('current')];
  });
  await waitFor(() => watch.lastError, 'the first failed poll');
  // Let several real poll ticks run just inside the six-second retry window.
  now += 5999;
  await delay(120);
  assert.equal(reads(), 1);
  assert.equal(tasks.current.status, 'running');

  const response = await fetch(bridge.baseUrl + '/v1/threads/fixture/watch', {
    method: 'POST', headers: { Authorization: 'Bearer ' + bridge.token, 'Content-Type': 'application/json' },
    body: '{}', signal: AbortSignal.timeout(4000),
  });
  assert.equal(response.status, 200);
  await response.json();
  await waitFor(() => tasks.current.status === 'completed', 'the explicit watch to bypass backoff');
  assert.equal(watch.explicit, true);
  assert.equal(watch.lastError, undefined);
  assert.equal(tasks.current.result, 'result of current');
});

test('a Claude history lookup can finish only the task already bound to the old turn', async t => {
  const { tasks, lookups } = await startWatch(t, {
    old: task('old', 'older-turn'),
    fresh: task('fresh', undefined, ['baseline']),
  }, () => [completed('baseline')], () => completed('older-turn'));
  await waitFor(() => tasks.old.status === 'completed', 'exact historical turn');
  assert.deepEqual(lookups, [[chat.threadId, 'older-turn']]);
  assert.equal(tasks.old.result, 'result of older-turn');
  assert.equal(tasks.fresh.turnId, undefined);
  assert.equal(tasks.fresh.status, 'running');
  assert.equal(tasks.fresh.result, undefined);
});

test('a failed Claude history lookup does not discard the recent page from the same poll', async t => {
  // The recent answer is visible once. Retrying the entire poll cannot recover it.
  const { tasks, lookups } = await startWatch(t, {
    old: task('old', 'older-turn'), current: task('current', 'current'),
  }, count => count === 1 ? [completed('current')] : [], () => { throw new Error('History unavailable'); });
  await waitFor(() => lookups.length && tasks.current.status === 'completed', 'the recent answer');
  assert.deepEqual(lookups[0], [chat.threadId, 'older-turn']);
  assert.equal(tasks.current.result, 'result of current');
  assert.equal(tasks.old.status, 'running');
  assert.equal(tasks.old.turnId, 'older-turn');
  assert.equal(tasks.old.result, undefined);
});
