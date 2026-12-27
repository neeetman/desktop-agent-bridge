import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import createSessionIndex from '../../src/console/session-index.cjs';
import {startBridge} from '../../src/core/bridge.mjs';

const UUID = '12345678-9abc-def0-1234-56789abcdef0';
const NODE = 'n_' + 'a'.repeat(26), OTHER = 'n_' + 'b'.repeat(26);
const REMOTE = 'remote-control:env_1';
function fixture({ lists = {}, answer, legacy, connected = true, read = async () => ({threadIds: ['hidden']}) } = {}) {
  const calls = [];
  const load = createSessionIndex({
    read,
    relayNodes: async () => ({ configured: true, connected, self: {nodeId: OTHER}, nodes: [
      {nodeId: NODE, name: 'workstation', online: true, key: 'private'},
      {nodeId: OTHER, name: 'self', online: true}, {nodeId: 'malformed', online: true},
    ] }),
    localPost: async (file, route, data, timeout) => {
      calls.push({file, route, data, timeout});
      if (route === '/v1/relay/threads') return answer;
      if (data.route === '/v1/capabilities') return legacy ? {} : {threadScopes: ['host', 'remote']};
      const value = lists[data.app];
      if (value instanceof Error) throw value;
      return value ?? {threads: []};
    },
  });
  return {load, calls};
}

test('local recent chats use one isolated listing per app, no remote request, no prompt or path returned', async () => {
  const row = {id: UUID, hostId: 'local', kind: 'codex', title: 'Twin', updatedAt: 1700000000,
    status: {type: 'active'}, cwd: 'C:\\private\\project', token: 'private', summary: 'private',
    awaiting: {kind: 'approval', question: 'private', options: ['private']}};
  const lists = {
    codex: {pinnedThreads: [row], threads: [row, {...row, id: 'remote', hostId: REMOTE}, {...row, id: 'alien', kind: 'chatgpt'}]},
    claude: {threads: [
      {id: 'local_a', hostId: 'local', kind: 'claude', title: 'Twin', linkId: 'session_secret0', updatedAt: 1700000001000},
      {id: 'local_b', hostId: 'local', kind: 'claude', title: 'No link', linkId: 'invalid'},
    ]},
    antigravity: {threads: [{id: 'hidden', hostId: 'local', title: 'private', projectName: 'private'}]},
    deepseek: Error('private'),
  };
  const {load, calls} = fixture({lists});
  const result = await load();
  assert.equal(result.source, 'local');
  assert.deepEqual(result.sources.map(x => x.id), ['local', 'codex', 'node:' + NODE]);
  assert.deepEqual(result.rows.map(x => x.threadId), ['local_a', UUID, 'local_b', 'hidden']);
  assert.deepEqual(result.unavailable, ['deepseek']);
  assert.equal(result.rows[1].project, 'project');
  assert.equal(result.rows[1].status, 'active');
  assert.equal(result.rows[1].awaiting, 'approval');
  assert.equal(result.rows[1].updatedAt, 1700000000000);
  assert.equal(result.rows.at(-1).protected, true);
  assert.equal(result.rows.at(-1).title, null);
  assert.doesNotMatch(JSON.stringify(result), /private|session_secret/);
  assert.deepEqual(result.rows.map(x => x.canOpen), [true, true, false, false]);
  assert.equal(load.canOpen('codex', UUID), true);
  assert.equal(load.canOpen('claude', 'local_b'), false);
  assert.equal(load.linkId('local_a'), 'session_secret0');
  assert.equal(calls.length, 5);
  assert.ok(calls.every(c => c.file === 'runtime/router/connection.json' && c.route === '/v1/native' && c.timeout <= 12000));
  assert.equal(calls.find(c => c.data.app === 'codex' && c.data.route.startsWith('/v1/threads')).data.route,
    '/v1/threads?limit=50&threadScope=host&hostId=local');
  await load('node:' + OTHER);
  assert.equal(load.canOpen('codex', UUID), false, 'a previous local id cannot open while browsing another source');
  lists.claude = Error('unavailable');
  await load();
  assert.equal(load.canOpen('claude', 'local_a'), false);
  assert.equal(load.linkId('local_a'), undefined);
});

test('remote discovery preserves host identity, unavailable hosts and empty pages, only discovered ids can be selected', async () => {
  const {load, calls} = fixture({lists: {codex: {
    remoteHostIds: [REMOTE, 'ssh:box', 'wsl:distro', 'durable'],
    unavailableHosts: [{hostId: 'ssh:box', error: 'private'}],
    threads: [REMOTE, 'ssh:box', 'local', 'durable'].map(hostId => ({id: UUID, hostId, title: 'Twin', kind: 'codex'})),
  }}});
  await assert.rejects(load('host:' + REMOTE), /Unknown/);
  assert.equal(calls.length, 0);
  const remote = await load('codex');
  assert.deepEqual(remote.rows.map(r => r.hostId), [REMOTE, 'ssh:box']);
  assert.ok(remote.rows.every(r => !r.canOpen));
  assert.deepEqual(remote.unavailable, ['codex']);
  assert.equal(remote.sources.find(s => s.id === 'host:ssh:box').online, false);
  assert.equal(remote.sources.find(s => s.id === 'host:wsl:distro').online, true);
  assert.doesNotMatch(JSON.stringify(remote), /private/);
  assert.equal(calls.at(-1).data.route, '/v1/threads?limit=50&threadScope=remote');
  const selected = await load('host:' + REMOTE);
  assert.deepEqual(selected.rows.map(r => r.hostId), [REMOTE]);
  assert.equal(calls.at(-1).data.route, '/v1/threads?limit=50&threadScope=host&hostId=remote-control%3Aenv_1');
  await assert.rejects(load('host:ssh:box&hostId=local'), /Unknown/);
  await assert.rejects(load({node: NODE}), /Unknown/);
});

test('relay queries only the chosen online roster member and trusts no cross-node deep link', async () => {
  const answer = {node: NODE, results: [
    {app: 'claude', threads: [{id: 'local_a', title: 'Twin', linkId: 'session_secret0', updatedAt: '2026-01-01T00:00:00Z'}]},
    {app: 'codex', threads: [{id: UUID, title: 'private', protected: true}, {id: 'other-host', hostId: REMOTE}]},
    {app: 'deepseek', error: 'private'}, {app: 'alien', threads: [{id: 'private'}]},
  ]};
  const {load, calls} = fixture({answer});
  const source = 'node:' + NODE;
  assert.deepEqual((await load('node:' + OTHER)).unavailable, ['relay']);
  assert.equal(calls.length, 0);
  const [a, b] = await Promise.all([load(source), load(source)]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].data, {node: NODE, limit: 50});
  assert.equal(calls[0].route, '/v1/relay/threads');
  assert.deepEqual(a, b);
  assert.deepEqual(a.unavailable, ['deepseek']);
  assert.deepEqual(a.rows.map(r => r.threadId), ['local_a', UUID]);
  assert.ok(a.rows.every(r => !r.canOpen && r.nodeId === NODE && r.hostId === null));
  assert.equal(load.canOpen('claude', 'local_a'), false);
  assert.doesNotMatch(JSON.stringify(a), /private|session_secret/);
  answer.node = OTHER;
  assert.deepEqual((await load(source)).rows, []);
  const offline = fixture({connected: false});
  assert.deepEqual((await offline.load(source)).unavailable, ['relay']);
  assert.equal(offline.calls.length, 0);
});

test('legacy services cannot expand a local request to all hosts, and a broken protection file fails closed', async () => {
  const {load, calls} = fixture({legacy: true, lists: {
    deepseek: {threads: Array.from({length: 60}, (_, i) => ({id: String(i), hostId: 'local'}))},
  }});
  const result = await load();
  assert.equal(result.rows.length, 50);
  assert.deepEqual(result.unavailable, ['codex']);
  assert.deepEqual(calls.filter(c => c.data.app === 'codex').map(c => c.data.route), ['/v1/capabilities']);
  const broken = fixture({read: async () => ({threadIds: {}})});
  await assert.rejects(broken.load(), /protection/);
  assert.equal(broken.calls.length, 0);
});

test('a chat protected after listing cannot later be opened from that result', async () => {
  const protectedIds = [];
  const {load} = fixture({lists: {codex: {threads: [{id: UUID, kind: 'codex', hostId: 'local'}]}},
    read: async () => ({threadIds: protectedIds})});
  await load('local');
  assert.equal(await load.authorizeOpen('codex', UUID), true);
  protectedIds.push(UUID);
  assert.equal(await load.authorizeOpen('codex', UUID), false);
  assert.equal(await load.authorizeOpen('claude', UUID), false);
});

test('HTTP scoped listings reject malformed combinations before invoking the native adapter', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-scoped-'));
  const calls = [];
  const tools = {close() {}, async call(name, args) { calls.push({name, args}); return {threads: []}; }};
  const bridge = await startBridge({tools, stateDir, port: 0, enableIpc: false});
  const request = route => fetch(bridge.baseUrl + route, {headers: {Authorization: 'Bearer ' + bridge.token}});
  try {
    assert.deepEqual((await (await request('/v1/capabilities')).json()).threadScopes, ['host', 'remote']);
    for (const query of ['threadScope=host', 'threadScope=host&hostId=invalid', 'threadScope=remote&hostId=local', 'threadScope=all'])
      assert.equal((await request('/v1/threads?' + query)).status, 400);
    assert.equal(calls.length, 0);
    assert.equal((await request('/v1/threads?threadScope=host&hostId=local')).status, 200);
    assert.deepEqual(calls, [{name: 'list_threads', args: {threadScope: 'host', hostId: 'local', limit: 50}}]);
  } finally {
    await bridge.close();
    await fs.rm(stateDir, {recursive: true, force: true});
  }
});
