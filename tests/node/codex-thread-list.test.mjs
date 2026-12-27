import test from 'node:test';
import assert from 'node:assert/strict';
import {DesktopTools} from '../../src/adapters/codex/native.mjs';
import {queryThreads} from '../../src/core/contracts.mjs';
import {nativeProbeRoute} from '../../src/supervisor/supervisor-policy.mjs';

const REMOTE = 'remote-control:env_1', SSH = 'ssh:box';
const row = (id, hostId, updatedAt, extra = {}) => ({id, hostId, updatedAt, kind: 'codex', status: 'idle', title: id, ...extra});
function desktop(answer, {modes = ['recent', 'history']} = {}) {
  const calls = [];
  const tools = new DesktopTools('fixture', 'caller', {windowGuard: async () => {},
    guardRuntime: async (_app, _capability, run) => run({binding: {generation: 1, activationEpoch: 1}, runningBuild: {}})});
  tools.rpc.request = async (method, params, timeoutMs) => {
    if (method === 'tools/list') return {tools: [{name: 'list_threads', inputSchema: {type: 'object', properties: modes ? {mode: {enum: modes}} : {}}}]};
    calls.push({tool: params.tool, args: params.arguments, timeoutMs});
    return {contentItems: [{text: JSON.stringify(await answer(params.tool, params.arguments))}]};
  };
  return {tools, calls};
}

test('Codex chats come from one history page per host, never from the full sidebar list', async () => {
  const pages = {local: [row('a', 'local', 30, {status: 'active', activeFlags: ['waitingOnUserInput']}), row('b', 'local', 10)], [REMOTE]: [row('r', REMOTE, 20)]};
  const {tools, calls} = desktop((tool, args) => tool === 'list_hosts'
    ? {hosts: [{hostId: 'local'}, {hostId: REMOTE}, {hostId: 'durable'}]} : {threads: pages[args.hostId], nextCursor: 'more'});
  const value = await tools.call('list_threads', {limit: 2});
  assert.deepEqual(value.threads.map(item => item.id), ['a', 'r']);
  assert.deepEqual(value.pinnedThreads, []);
  assert.equal(value.unavailableHosts, undefined);
  const lists = calls.filter(call => call.tool === 'list_threads');
  assert.deepEqual(lists.map(call => call.args.hostId).sort(), ['local', REMOTE]);
  assert.ok(lists.every(call => call.args.mode === 'history' && call.args.limit === 2));
  assert.equal(tools.resolveThreadHostId('r'), REMOTE);
  const listed = queryThreads(value, new URLSearchParams());
  assert.deepEqual(listed.threads[0].awaiting, {kind: 'input'});
  assert.match(listed.coverage, /connected remote hosts/);
});

test('an unreachable remote host is reported and does not hide the other chats', async () => {
  const {tools, calls} = desktop((tool, args) => {
    if (tool === 'list_hosts') return {hosts: [{hostId: REMOTE}, {hostId: SSH}]};
    if (args.hostId === REMOTE) throw new Error('Native request timeout');
    return {threads: [row(args.hostId, args.hostId, 1)]};
  });
  const value = await tools.call('list_threads', {limit: 50});
  assert.deepEqual(value.threads.map(item => item.id).sort(), ['local', SSH]);
  assert.deepEqual(value.unavailableHosts, [{hostId: REMOTE, error: 'Native request timeout'}]);
  assert.ok(calls.find(call => call.args.hostId === REMOTE).timeoutMs < calls.find(call => call.args.hostId === 'local').timeoutMs);
  const noHosts = desktop(tool => { if (tool === 'list_hosts') throw new Error('Unknown tool'); return {threads: [row('a', 'local', 1)]}; });
  assert.deepEqual((await noHosts.tools.call('list_threads', {limit: 5})).threads.map(item => item.id), ['a']);
});

test('a local failure or a changed response is an error, not an empty list', async () => {
  const failing = desktop(tool => { if (tool === 'list_hosts') return {hosts: []}; throw new Error('local list failed'); });
  await assert.rejects(failing.tools.call('list_threads', {limit: 1}), /local list failed/);
  const changed = desktop(tool => tool === 'list_hosts' ? {hosts: []} : {items: []});
  await assert.rejects(changed.tools.call('list_threads', {limit: 1}), {code: 'CONTRACT_MISMATCH'});
});

test('a Codex build without the history mode keeps the recent list', async () => {
  const {tools, calls} = desktop(() => ({pinnedThreads: [row('p', SSH, 2)], threads: [row('a', 'local', 1)]}), {modes: null});
  const value = await tools.call('list_threads', {limit: 1});
  assert.deepEqual(value.pinnedThreads.map(item => item.id), ['p']);
  assert.deepEqual(calls.map(call => [call.tool, call.args]), [['list_threads', {limit: 1}]]);
  assert.equal(tools.resolveThreadHostId('p'), SSH);
});

test('strict console listings cannot fall back to a combined sidebar or alter the delivery cache', async () => {
  const old = desktop(() => ({}), {modes: null});
  await assert.rejects(old.tools.call('list_threads', {threadScope: 'host', hostId: 'local'}), {code: 'CAPABILITY_UNSUPPORTED'});
  assert.deepEqual(old.calls, []);
  const {tools, calls} = desktop((name, args) => {
    if (name === 'list_hosts') return {hosts: ['local', REMOTE, SSH, SSH, 'durable'].map(hostId => ({hostId}))};
    if (args.hostId === SSH) throw Error('offline');
    return {threads: [row('same-id', args.hostId, 12), row('other', 'durable', 13)]};
  });
  const remote = await tools.call('list_threads', {threadScope: 'remote'});
  assert.deepEqual(calls.map(c => c.args.hostId), [undefined, REMOTE, SSH]);
  assert.deepEqual(remote.remoteHostIds, [REMOTE, SSH]);
  assert.deepEqual(remote.unavailableHosts.map(h => h.hostId), [SSH]);
  assert.deepEqual(remote.threads.map(t => t.id), ['same-id']);
  assert.equal(tools.resolveThreadHostId('same-id'), 'local');
  const selected = await tools.call('list_threads', {threadScope: 'host', hostId: REMOTE});
  assert.deepEqual(calls.at(-1).args, {mode: 'history', hostId: REMOTE, limit: 50});
  assert.deepEqual(selected.threads.map(t => t.id), ['same-id']);
  assert.equal(tools.resolveThreadHostId('same-id'), 'local');
});

test('a health probe asks Codex about this machine only', async () => {
  assert.equal(nativeProbeRoute('codex'), '/v1/threads?limit=1&hostId=local');
  assert.equal(nativeProbeRoute('claude'), '/v1/threads?limit=1');
  const {tools, calls} = desktop(() => ({threads: [row('a', 'local', 1)]}));
  assert.deepEqual((await tools.call('list_threads', {limit: 1, hostId: 'local'})).threads.map(item => item.id), ['a']);
  assert.deepEqual(calls.map(call => [call.tool, call.args.hostId]), [['list_threads', 'local']]);
  const old = desktop(() => ({pinnedThreads: [], threads: []}), {modes: null});
  await old.tools.call('list_threads', {limit: 1, hostId: 'local'});
  assert.deepEqual(old.calls.map(call => call.args), [{limit: 1}], 'an older build is not sent a field it does not know');
});
