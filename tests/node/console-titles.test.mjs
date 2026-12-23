import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import test from 'node:test';

const {chatTitles} = createRequire(import.meta.url)('../../src/console/titles.cjs');
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

test('titles come from every machine, from single chats a list leaves out, and outlive a closed app', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'titles-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const file = path.join(directory, 'console', 'titles.json'), asked = [];
  let clock = 0, codexOpen = true;
  const post = async (route, body) => {
    asked.push([route, body.node ?? '', body.app ?? '', body.threadId ?? body.route ?? '']);
    if (route === '/v1/relay/threads') return {results: [{app: 'antigravity', threads: [{id: 'far', title: ' 远端文档 '}]}, {app: 'codex', error: 'UNAVAILABLE'}]};
    if (route === '/v1/relay/thread') return {thread: {id: body.threadId, title: '已归档的远端会话'}};
    if (body.app === 'codex' && !codexOpen) throw Error('Exactly one codex desktop main process is required');
    if (body.route.startsWith('/v1/threads?')) return {threads: body.app === 'codex' ? [{id: 'c1', title: '代码审查'}, {id: 'c2', title: ''}] : []};
    throw Error('missing');
  };
  const make = () => chatTitles({file, post, now: () => clock, nodes: async () => [{nodeId: 'n_b', online: true}, {nodeId: 'n_off', online: false}]});
  const titles = make(), missing = [{node: 'n_b', app: 'claude', threadId: 'old'}, {node: '', app: 'claude', threadId: 'gone'}, {app: 'nope', threadId: 'x'}, null];
  assert.deepEqual(await titles(missing), {'codex|c1': '代码审查'}, 'this machine first, without waiting for the others');
  await settle();
  const all = {'codex|c1': '代码审查', 'n_b|antigravity|far': '远端文档', 'n_b|claude|old': '已归档的远端会话'};
  assert.deepEqual(await titles(missing), all);
  await settle();
  assert.equal(asked.filter(([route]) => route === '/v1/relay/threads').length, 1, 'other machines are not asked at every call');
  assert.equal(asked.filter(row => row[3].endsWith('gone')).length, 1, 'a chat without a title is not asked for again and again');
  assert.ok(!asked.some(row => row[1] === 'n_off' || row[2] === 'nope'));

  codexOpen = false; clock += 11 * 60 * 1000;
  assert.deepEqual(await make()([]), all, 'kept after a restart, with the app closed');
});
