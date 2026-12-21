// End-to-end, offline: the controller core, a relay, a relay-link and a router with a
// fake desktop. Covers the state slot, alerts, requests and passkey-signed commands.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { startRelay } from '../../src/relay/relay-server.mjs';
import { NodeStore, plainProtector } from '../../src/relay/node-store.mjs';
import { RelayLink, enroll, routerClient, alertsFrom } from '../../src/relay/relay-link.mjs';
import { startRouter } from '../../src/mcp/peer-router.mjs';
import { Controller } from '../../src/controller/controller.mjs';
import { MemoryStore } from '../../src/controller/store.mjs';
import { webAuthenticator, ORIGIN } from './relay-fixtures.mjs';
import { b64u, randomBytes } from '../../src/relay/encoding.mjs';
import { relayCommand } from '../../src/cli/bridge-cli.mjs';
import { accessLevel, validateAccess } from '../../src/relay/controller-access.mjs';

const TOKEN = 'mesh-token';
const waitFor = async (check, label, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};

function fakeDesktop(threads) {
  return async (app, route) => {
    const match = /^\/v1\/threads\/([^/?]+)(\/settings)?$/.exec(route);
    if (match) {
      const thread = threads.find(t => t.app === app && t.id === decodeURIComponent(match[1]));
      if (!thread) throw Object.assign(new Error('Claude session not found'), { status: 404 });
      if (match[2]) return { settings: {} };
      return { thread: { id: thread.id, kind: app, hostId: 'local', cwd: thread.cwd, title: thread.title, status: { type: 'idle' } }, turns: [{ id: 't1', items: [{ type: 'agentMessage', text: `内容 ${thread.id}` }] }] };
    }
    if (route.startsWith('/v1/threads?')) return { threads: threads.filter(t => t.app === app).map(t => ({ id: t.id, kind: app, hostId: 'local', cwd: t.cwd, title: t.title, status: 'idle' })) };
    if (/\/messages$/.test(route)) return { id: 'task-1', status: 'running' };
    if (route.startsWith('/v1/tasks/')) return { status: 'completed', result: '', turnId: null };
    return {};
  };
}

test('controller access levels: a missing or broken file never widens access', () => {
  const id = 'c_' + 'a'.repeat(26);
  assert.equal(accessLevel(null, id), 'peer');
  assert.equal(accessLevel({ version: 1, controllers: { [id]: { level: 'owner' } } }, id), 'owner');
  assert.equal(accessLevel({ version: 1, controllers: { [id]: { level: 'watch' } } }, id), 'watch');
  assert.equal(accessLevel({ version: 1, controllers: { [id]: { level: 'root' } } }, id), 'peer');
  assert.equal(accessLevel({ version: 2 }, id), 'peer');
  assert.throws(() => validateAccess({ version: 1, controllers: { nope: { level: 'owner' } } }));
});

test('a phone controller sees the state slot and alerts, reads chats and runs signed commands exactly once', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-controller2-'));
  const relay = await startRelay({ relayOrigin: ORIGIN, meshCreationToken: TOKEN });
  const events = [];
  let link, phone, router;
  try {
    const threads = [{ app: 'claude', id: 'a-claude', cwd: 'C:/home', title: 'Claude 主会话' }, { app: 'codex', id: 'b-codex', cwd: 'D:/work', title: 'Codex 评审' },
      { app: 'codex', id: 'secret', cwd: 'D:/private', title: '私密标题' }];
    const store = new NodeStore(path.join(root, 'relay'), { protector: plainProtector });
    store.writeConfig({ relayUrl: relay.url, relayOrigin: ORIGIN, meshId: null });
    await store.createIdentity('desk');
    router = await startRouter({ directory: path.join(root, 'router'), port: 0, backendRequest: fakeDesktop(threads), delegationPath: path.join(root, 'none.json') });
    router.router.skillState = () => ({ state: 'current' });
    fs.writeFileSync(path.join(root, 'router', 'protected-threads.json'), JSON.stringify({ threadIds: ['secret'] }));
    const call = routerClient(path.join(root, 'router', 'connection.json'));

    // The phone: device keys plus a synced passkey (signCount 0, as iCloud Keychain reports).
    const authenticator = await webAuthenticator();
    phone = await Controller.setup({ store: new MemoryStore(), authenticator, name: 'phone', relayUrl: relay.url, relayOrigin: ORIGIN, WebSocketImpl: WebSocket, onEvent: event => events.push(event) });
    let linkSeen; const shown = new Promise(resolve => { linkSeen = resolve; });
    const joined = enroll({ store, onLink: linkSeen, WebSocketImpl: WebSocket });
    const created = await phone.createMesh({ token: TOKEN, links: [await shown] });
    assert.deepEqual(created.enrolled, ['desk']);
    assert.equal((await joined).meshId, created.meshId);

    // A pending decision on the desk is an alert for the phone.
    const decision = await call('/v1/request-decision', { from: { app: 'codex', threadId: 'b-codex' }, to: { app: 'claude', threadId: 'a-claude' }, question: '先做哪个？', options: ['甲', '乙'] });
    // The console lists every chat's decisions (no who); a chat lists the ones it answers.
    assert.equal((await call('/v1/decisions', { status: 'pending' })).decisions.length, 1);
    assert.deepEqual((await call('/v1/decisions', { who: { app: 'codex', threadId: 'b-codex' }, status: 'pending' })).decisions, []);
    link = await new RelayLink({ store, router: call, pollMs: 25, slotPolicy: { checkMs: 50, refreshMs: 3600000, ttlMs: 86400000, alertRepeatMs: 3600000, alertTtlMs: 86400000 } }).start();
    await phone.connect();
    const nodeId = phone.roster.nodes[0].nodeId;
    const access = (...rest) => relayCommand(['relay', 'access', ...rest], { directory: path.join(root, 'relay'), protector: plainProtector });

    // §11.5 default: the phone is only a peer here. It sees health and counts, nothing exposed is readable, commands are refused.
    const peerView = await waitFor(() => phone.view.nodes[nodeId]?.state?.access === 'peer' && phone.view.nodes[nodeId], 'peer-level slot');
    assert.deepEqual([peerView.state.decisions, peerView.state.queue.attention], [[], undefined]);
    assert.doesNotMatch(JSON.stringify(peerView.state), /先做哪个/);
    assert.equal(Object.keys(phone.view.alerts).some(key => key.includes('decision:')), false);
    assert.deepEqual((await phone.listThreads(nodeId, { app: 'codex' })).result.results, []);
    assert.equal((await phone.readThread(nodeId, { app: 'codex', threadId: 'b-codex' })).error.code, 'THREAD_NOT_EXPOSED');
    const denied = await phone.command(nodeId, 'thread.protect', { object: 'a-claude' });
    assert.deepEqual([denied.response.outcome, denied.response.error.code], ['error', 'CONTROLLER_NOT_AUTHORIZED']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'router', 'protected-threads.json'))).threadIds, ['secret']);
    // Exposure rules may name the controller, exactly as for a node.
    fs.writeFileSync(path.join(root, 'relay', 'exposure.json'), JSON.stringify({ version: 1, rules: [{ peers: ['phone'], app: 'codex', projects: ['D:/work'], allow: ['list', 'read'] }] }));
    assert.deepEqual((await phone.listThreads(nodeId, { app: 'codex' })).result.results[0].threads.map(t => t.id), ['b-codex']);
    assert.equal((await phone.readThread(nodeId, { app: 'codex', threadId: 'b-codex' })).outcome, 'ok');
    fs.rmSync(path.join(root, 'relay', 'exposure.json'));

    // Owner access is granted only on this machine.
    assert.deepEqual((await access('list')).controllers.map(c => [c.name, c.level]), [['phone', 'peer']]);
    await assert.rejects(access('set', '--controller', 'phone', '--level', 'admin'), e => e.code === 'INVALID_ARGUMENT');
    await assert.rejects(access('set', '--controller', 'tablet', '--level', 'owner'), e => e.code === 'UNKNOWN_CONTROLLER');
    assert.deepEqual((await access('set', '--controller', 'phone', '--level', 'owner')).changed, { controllerId: phone.keys.id, name: 'phone', from: 'peer', to: 'owner' });
    assert.ok(fs.readFileSync(path.join(root, 'relay', 'audit.jsonl'), 'utf8').includes('"event":"controller.access"'));
    const view = await waitFor(() => phone.view.nodes[nodeId]?.state?.access === 'owner' && phone.view.nodes[nodeId], 'owner-level slot');
    assert.equal(view.state.access, 'owner');
    assert.equal(view.state.node.name, 'desk');
    assert.equal(view.state.decisions[0].question, '先做哪个？');
    assert.equal(view.state.relay.paused, false);
    const alert = await waitFor(() => phone.view.alerts[`${nodeId}|decision:${decision.id}`], 'decision alert');
    assert.equal(alert.category, 'decision');
    assert.ok((await waitFor(async () => (await call('/v1/relay/nodes')).nodes, 'nodes')));
    assert.deepEqual(Object.keys(alertsFrom({ decisions: [{ id: 'd' }], queue: { attention: [{ id: 'm', stage: 'unknown' }] }, health: { apps: { codex: { ok: false } } } })), ['decision:d', 'message:m', 'node:codex']);

    // Requests: the controller sees every chat; a protected one without its title or content.
    const listed = await phone.listThreads(nodeId, { app: 'codex' });
    assert.equal(listed.outcome, 'ok');
    assert.deepEqual(listed.result.results[0].threads.map(t => [t.id, t.title, t.protected ?? false]), [['b-codex', 'Codex 评审', false], ['secret', null, true]]);
    const read = await phone.readThread(nodeId, { app: 'codex', threadId: 'b-codex' });
    assert.equal(read.outcome, 'ok'); assert.match(JSON.stringify(read.result), /内容 b-codex/);
    const hidden = await phone.readThread(nodeId, { app: 'codex', threadId: 'secret' });
    assert.deepEqual([hidden.outcome, hidden.error.code], ['error', 'THREAD_PROTECTED']);
    assert.equal((await phone.getState(nodeId)).result.node.name, 'desk');

    // A signed command runs once; resending it (same approval) answers from the record.
    const before = authenticator.calls.length;
    const protect = await phone.command(nodeId, 'thread.protect', { object: 'a-claude' });
    assert.equal(authenticator.calls.length, before + 1, 'one passkey prompt per command');
    assert.deepEqual([protect.response.outcome, protect.response.result], ['ok', { threadId: 'a-claude', protected: true }]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'router', 'protected-threads.json'))).threadIds, ['secret', 'a-claude']);
    fs.writeFileSync(path.join(root, 'router', 'protected-threads.json'), JSON.stringify({ threadIds: ['secret'] }));
    const again = await phone.resend(protect.command);
    assert.deepEqual([again.outcome, again.result], ['ok', { threadId: 'a-claude', protected: true }]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'router', 'protected-threads.json'))).threadIds, ['secret'], 'not run a second time');
    const audit = fs.readFileSync(path.join(root, 'relay', 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(e => e.event === 'command');
    assert.equal(audit.length, 1); assert.equal(audit[0].action, 'thread.protect');

    // A command that started but whose result was never recorded is reported as unknown.
    router.router.state.relay.commands[protect.command.id] = { ...router.router.state.relay.commands[protect.command.id], status: 'started', result: undefined };
    const unknown = await phone.resend(protect.command);
    assert.deepEqual([unknown.outcome, unknown.error.code], ['unknown', 'OUTCOME_UNKNOWN']);

    // Tampering after signing is refused by the link, before the router sees it.
    const forged = { ...protect.command, id: crypto.randomUUID(), nonce: b64u(randomBytes(16)), params: { sneaky: true } };
    const refused = await phone.resend(forged);
    assert.equal(refused.outcome, 'error'); assert.equal(refused.error.code, 'CHALLENGE_MISMATCH');
    // Reusing an approval under another command id runs nothing.
    const replayed = await phone.resend({ ...protect.command, id: crypto.randomUUID() });
    assert.deepEqual([replayed.outcome, replayed.error.code], ['error', 'REPLAYED']);
    // Actions this machine does not offer, and local-only ones.
    assert.equal((await phone.command(nodeId, 'task.approve', { object: 'x' })).response.error.code, 'UNSUPPORTED_ACTION');

    // Pause and resume: the state shows it, and resume reconnects the link.
    assert.equal((await phone.command(nodeId, 'link.pause')).response.outcome, 'ok');
    assert.equal((await phone.getState(nodeId)).result.relay.paused, true);
    await waitFor(() => phone.view.nodes[nodeId].state.relay.paused, 'paused in the slot');
    assert.equal((await phone.command(nodeId, 'link.resume')).response.outcome, 'ok');
    await waitFor(async () => (await call('/v1/relay/nodes')).connected !== false && !router.router.state.relay.paused, 'resumed');

    // Archiving a finished message (the decision request was delivered); unknown IDs are refused.
    await waitFor(() => router.router.state.jobs[decision.messageId]?.status === 'completed', 'decision request delivered');
    const archived = await phone.command(nodeId, 'message.archive', { params: { messageIds: [decision.messageId] } });
    assert.deepEqual([archived.response.outcome, archived.response.result], ['ok', { archivedMessageIds: [decision.messageId] }]);
    assert.ok(router.router.state.messages[decision.messageId].archivedAt);
    const missing = await phone.command(nodeId, 'message.archive', { params: { messageIds: ['nope'] } });
    assert.equal(missing.response.error.code, 'MESSAGE_NOT_FOUND');

    // Answering the decision resolves the alert.
    await call('/v1/answer-decision', { from: { app: 'claude', threadId: 'a-claude' }, decisionId: decision.id, answer: '甲' });
    await waitFor(() => !phone.view.alerts[`${nodeId}|decision:${decision.id}`], 'alert resolved');
    assert.deepEqual(phone.view.nodes[nodeId].state.decisions, []);

    // none: no reads, no commands, and the slot shrinks to the node name.
    await access('set', '--controller', 'phone', '--level', 'none');
    assert.equal((await phone.listThreads(nodeId, { app: 'codex' })).error.code, 'CONTROLLER_NOT_AUTHORIZED');
    assert.deepEqual((await phone.getState(nodeId)).result, { node: { name: 'desk', protocol: 2 }, access: 'none' });
    await waitFor(() => phone.view.nodes[nodeId].state.access === 'none', 'none-level slot');
  } finally {
    phone?.close(); await link?.stop(); await router?.close?.(); await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a watch controller sees the chats waiting for their person, without commands or reads past exposure', async () => {
  const { ControllerWatch } = await import('../../src/relay/controller-watch.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-watch-'));
  const relay = await startRelay({ relayOrigin: ORIGIN, meshCreationToken: TOKEN });
  let link, phone, router, watch;
  try {
    const awaiting = {
      'a-claude': { kind: 'input', question: '用哪个分支？', options: ['main', 'dev'] },
      secret: { kind: 'approval', tool: 'Bash', title: 'rm -rf D:/private' },
    };
    const threads = [{ app: 'claude', id: 'a-claude', cwd: 'C:/home', title: 'Claude 主会话' }, { app: 'codex', id: 'secret', cwd: 'D:/private', title: '私密标题' },
      { app: 'codex', id: 'b-codex', cwd: 'D:/work', title: 'Codex 评审' }];
    const base = fakeDesktop(threads);
    const backend = async (app, route) => {
      const answer = await base(app, route);
      if (route.startsWith('/v1/threads?')) answer.threads = answer.threads.map(t => awaiting[t.id] ? { ...t, awaiting: awaiting[t.id] } : t);
      return answer;
    };
    const store = new NodeStore(path.join(root, 'relay'), { protector: plainProtector });
    store.writeConfig({ relayUrl: relay.url, relayOrigin: ORIGIN, meshId: null });
    await store.createIdentity('desk');
    router = await startRouter({ directory: path.join(root, 'router'), port: 0, backendRequest: backend, delegationPath: path.join(root, 'none.json') });
    router.router.skillState = () => ({ state: 'current' });
    fs.writeFileSync(path.join(root, 'router', 'protected-threads.json'), JSON.stringify({ threadIds: ['secret'] }));
    const call = routerClient(path.join(root, 'router', 'connection.json'));
    phone = await Controller.setup({ store: new MemoryStore(), authenticator: await webAuthenticator(), name: 'console', relayUrl: relay.url, relayOrigin: ORIGIN, WebSocketImpl: WebSocket });
    let linkSeen; const shown = new Promise(resolve => { linkSeen = resolve; });
    const joined = enroll({ store, onLink: linkSeen, WebSocketImpl: WebSocket });
    await phone.createMesh({ token: TOKEN, links: [await shown] });
    await joined;
    link = await new RelayLink({ store, router: call, pollMs: 25, slotPolicy: { checkMs: 50, refreshMs: 3600000, ttlMs: 86400000, alertRepeatMs: 3600000, alertTtlMs: 86400000 } }).start();
    await phone.connect();
    const nodeId = phone.roster.nodes[0].nodeId;
    const access = (...rest) => relayCommand(['relay', 'access', ...rest], { directory: path.join(root, 'relay'), protector: plainProtector });

    // At peer the state names no waiting chat.
    const peerView = await waitFor(() => phone.view.nodes[nodeId]?.state?.access === 'peer' && phone.view.nodes[nodeId], 'peer-level slot');
    assert.equal(peerView.state.waiting, undefined);
    assert.doesNotMatch(JSON.stringify(peerView.state), /用哪个分支/);

    // watch: the waiting chats, but no commands, and listing and reading still follow exposure.
    assert.equal((await access('set', '--controller', 'console', '--level', 'watch')).changed.to, 'watch');
    await waitFor(() => phone.view.nodes[nodeId]?.state?.access === 'watch', 'watch-level slot');
    const denied = await phone.command(nodeId, 'thread.protect', { object: 'a-claude' });
    assert.deepEqual([denied.response.outcome, denied.response.error.code], ['error', 'CONTROLLER_NOT_AUTHORIZED']);
    assert.deepEqual((await phone.listThreads(nodeId, { app: 'codex' })).result.results, []);
    assert.equal((await phone.readThread(nodeId, { app: 'claude', threadId: 'a-claude' })).error.code, 'THREAD_NOT_EXPOSED');
    phone.close();

    // The console's watcher: same controller keys, a fresh login, the slot again from the relay.
    const soft = { stored: { relayUrl: relay.url, relayOrigin: ORIGIN }, entry: phone.entry, keys: phone.keys, chain: () => phone.chain };
    watch = await new ControllerWatch({ soft, WebSocketImpl: WebSocket }).start();
    const [row] = await waitFor(() => { const rows = watch.states(); return rows[0]?.state?.waiting?.length === 2 && rows; }, 'watch state with waiting chats');
    assert.deepEqual([row.nodeId, row.name, row.state.access], [nodeId, 'desk', 'watch']);
    const byId = Object.fromEntries(row.state.waiting.map(item => [item.threadId, item]));
    assert.deepEqual([byId['a-claude'].app, byId['a-claude'].title, byId['a-claude'].kind, byId['a-claude'].question, byId['a-claude'].options], ['claude', 'Claude 主会话', 'input', '用哪个分支？', ['main', 'dev']]);
    // A protected chat says only that it waits, and of which kind.
    assert.deepEqual(Object.keys(byId.secret).sort(), ['app', 'at', 'kind', 'protected', 'threadId']);
    assert.doesNotMatch(JSON.stringify(row.state), /私密标题|rm -rf/);
    assert.ok(watch.connected);
    // Paused while the CLI signs in as the same controller, then back.
    watch.pause();
    await waitFor(() => !watch.connected, 'paused watcher to disconnect');
    watch.resume();
    await waitFor(() => watch.connected, 'resumed watcher to reconnect');
    // A waiting chat is also an alert, so a phone can be told.
    assert.deepEqual(alertsFrom({ waiting: [{ app: 'claude', threadId: 'a-claude', question: '用哪个分支？' }] }), { 'waiting:claude:a-claude': { category: 'waiting', ref: 'a-claude', summary: '用哪个分支？' } });
  } finally {
    watch?.stop(); phone?.close(); await link?.stop(); await router?.close(); await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
