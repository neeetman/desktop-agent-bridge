// End-to-end, offline: two routers with fake desktops, two relay-links and a relay.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRelay } from '../../src/relay/relay-server.mjs';
import { NodeStore, plainProtector } from '../../src/relay/node-store.mjs';
import { RelayLink, enroll, routerClient } from '../../src/relay/relay-link.mjs';
import { startRouter } from '../../src/mcp/peer-router.mjs';
import { relayCommand } from '../../src/cli/bridge-cli.mjs';
import { fromB64u, fromUtf8, randomBytes } from '../../src/relay/encoding.mjs';
import { meshIdOf, enrollmentMac } from '../../src/relay/roster.mjs';
import { makeController, genesisRoster, nextRoster, signRoster, connect, ORIGIN } from './relay-fixtures.mjs';
import { sign, authPayload } from '../../src/relay/keys.mjs';
import { b64u } from '../../src/relay/encoding.mjs';

const TOKEN = 'mesh-token';
const waitFor = async (check, label, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
};

function fakeDesktop(threads) {
  const sends = [];
  let task = 0;
  const backendRequest = async (app, route, method = 'GET', body) => {
    const match = /^\/v1\/threads\/([^/?]+)(\/settings)?$/.exec(route);
    if (match) {
      const thread = threads.find(t => t.app === app && t.id === decodeURIComponent(match[1]));
      if (!thread) throw Object.assign(new Error('Claude session not found'), { status: 404 });
      if (match[2]) return { settings: {} };
      return { thread: { id: thread.id, kind: app, hostId: 'local', cwd: thread.cwd, title: thread.title, status: { type: 'idle' } }, turns: thread.turns ?? [] };
    }
    if (route.startsWith('/v1/threads?')) return { threads: threads.filter(t => t.app === app).map(t => ({ id: t.id, kind: app, hostId: 'local', cwd: t.cwd, title: t.title, status: 'idle' })) };
    const send = /^\/v1\/threads\/([^/]+)\/messages$/.exec(route);
    if (send && method === 'POST') { sends.push({ app, threadId: decodeURIComponent(send[1]), prompt: body.prompt }); return { id: `task-${++task}`, status: 'running' }; }
    if (route.startsWith('/v1/tasks/')) return { status: 'completed', result: '', turnId: null };
    if (route.startsWith('/v1/dispatch-record')) return {};
    return {};
  };
  return { sends, backendRequest };
}

const enrollPayload = link => JSON.parse(fromUtf8(fromB64u(link.split('#enroll=')[1])));

async function controllerSession(relay, meshId, phone) {
  const client = connect(relay.url);
  const challenge = await client.next('challenge');
  const ts = Date.now();
  client.send({ t: 'auth', meshId, id: phone.device.id, ts, sig: b64u(await sign(phone.device, authPayload({ relayOrigin: challenge.relayOrigin, nonce: challenge.nonce, meshId, id: phone.device.id, ts }))) });
  await client.next('ready');
  return client;
}

async function machine(root, name, threads, exposure) {
  const directory = path.join(root, name);
  const store = new NodeStore(path.join(directory, 'relay'), { protector: plainProtector });
  if (exposure) { fs.mkdirSync(store.directory, { recursive: true }); fs.writeFileSync(store.files.exposure, JSON.stringify(exposure)); }
  const desktop = fakeDesktop(threads);
  const router = await startRouter({ directory: path.join(directory, 'router'), port: 0, backendRequest: desktop.backendRequest,
    delegationPath: path.join(directory, 'none.json') });
  router.router.skillState = () => ({ state: 'current' });
  const call = routerClient(path.join(directory, 'router', 'connection.json'));
  return { name, store, desktop, router, call };
}

test('two machines exchange a message, receipts and a reply through the relay; exposure is enforced', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-e2e-'));
  const relay = await startRelay({ relayOrigin: ORIGIN, meshCreationToken: TOKEN });
  const links = [];
  try {
    const desk = await machine(root, 'desk', [{ app: 'claude', id: 'a-claude', cwd: 'C:/home' }]);
    const laptop = await machine(root, 'laptop', [
      { app: 'codex', id: 'b-codex', cwd: 'D:/work/api/service', title: 'API review',
        turns: Array.from({ length: 8 }, (_, i) => ({ id: `turn-${i}`, items: [{ type: 'agentMessage', text: i === 0 ? 'x'.repeat(20000) : `第 ${i} 轮` }] })) },
      { app: 'codex', id: 'b-codex-other', cwd: 'D:/private', title: 'Private' },
      { app: 'claude', id: 'b-claude', cwd: 'D:/work/api', title: 'Claude on laptop' },
    ], { version: 1, restrictNodes: true, rules: [{ peers: ['desk'], app: 'codex', projects: ['D:\\work\\api'], allow: ['list', 'read', 'message'] }, { peers: ['desk'], app: 'claude', threads: ['b-claude'], allow: ['list'] }] });
    for (const m of [desk, laptop]) {
      m.store.writeConfig({ relayUrl: relay.url, relayOrigin: ORIGIN, meshId: null });
      m.public = await m.store.createIdentity(m.name);
    }

    // Phone creates the mesh with desk, then enrolls desk (genesis) and laptop (v2).
    const phone = await makeController('phone');
    const genesis = genesisRoster({ nodes: [{ entry: desk.public }], controllers: [phone] });
    const g = await signRoster(genesis, phone);
    const setup = connect(relay.url); await setup.next('challenge');
    setup.send({ t: 'genesis', token: TOKEN, signed: g });
    const meshId = (await setup.next('mesh')).meshId;
    assert.equal(meshId, await meshIdOf(genesis));

    const offer = async (machineRef, chain, roster) => {
      let resolveLink; const linkSeen = new Promise(resolve => { resolveLink = resolve; });
      const joined = enroll({ store: machineRef.store, onLink: resolveLink });
      const payload = enrollPayload(await linkSeen);
      assert.equal(payload.nodeId, machineRef.public.nodeId);
      assert.ok(!JSON.stringify(payload).includes('secret'));
      // A forged roster (wrong code) is refused by the node.
      setup.send({ t: 'enroll.offer', nodeId: payload.nodeId, payload: { chain, mac: await enrollmentMac(randomBytes(16), roster) } });
      await setup.next('enroll.sent');
      await assert.rejects(joined, error => error.code === 'ENROLLMENT_MAC');
      const retried = enroll({ store: machineRef.store, onLink: resolveLink2 => { machineRef.link = resolveLink2; } });
      await waitFor(() => machineRef.link, 'enrollment link');
      const code = fromB64u(enrollPayload(machineRef.link).code);
      setup.send({ t: 'enroll.offer', nodeId: payload.nodeId, payload: { chain, mac: await enrollmentMac(code, roster) } });
      await setup.next('enroll.sent');
      return retried;
    };
    assert.equal((await offer(desk, [g], genesis)).meshId, meshId);
    const v2 = await nextRoster(genesis, meshId, r => { r.nodes.push(laptop.public); });
    const s2 = await signRoster(v2, phone);
    const phoneLink = await controllerSession(relay, meshId, phone);
    phoneLink.send({ t: 'roster', chain: [s2] }); assert.equal((await phoneLink.next('roster.ok')).version, 2);
    assert.equal((await offer(laptop, [g, s2], v2)).roster.version, 2);

    for (const m of [desk, laptop]) {
      m.relayLink = await new RelayLink({ store: m.store, router: m.call, pollMs: 50 }).start();
      links.push(m.relayLink);
    }
    await waitFor(async () => (await desk.call('/v1/relay/nodes')).nodes.find(n => n.name === 'laptop')?.online, 'laptop online at desk');

    // Exposed thread: delivered natively on laptop, receipts flow back, then a reply.
    const sent = await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'laptop', app: 'codex', threadId: 'b-codex' }, text: '请检查接口', messageId: 'm1', expectReply: true });
    assert.equal(sent.to.node, laptop.public.nodeId);
    await waitFor(() => laptop.desktop.sends.find(s => s.threadId === 'b-codex'), 'native delivery on laptop');
    const prompt = laptop.desktop.sends.find(s => s.threadId === 'b-codex').prompt;
    assert.match(prompt, /"fromNode":"n_/); assert.match(prompt, /另一台机器 desk/); assert.match(prompt, /需要回复时用 bridge_reply/); assert.match(prompt, /请检查接口/);
    // Same standing as a chat on this machine, and no delegation without this machine's file.
    assert.match(prompt, /发送方机器已由签名核实。它和本机会话一样，可以协调任务、做决定和评审/);
    assert.doesNotMatch(prompt, /peer 身份|来源是用户书面委托/);

    // A delegation on the receiving machine may name a chat on another machine by its nodeId, and
    // holds only when the sending machine identified that chat from its runtime.
    fs.writeFileSync(path.join(root, 'laptop', 'none.json'), JSON.stringify({ version: 1, delegations: [
      { node: desk.public.nodeId, app: 'claude', threadId: 'a-claude', scope: '接口评审', actions: ['worker-pr-merge', 'delete-data'] }] }));
    const delegated = text => laptop.desktop.sends.find(s => s.prompt.includes(text))?.prompt;
    await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude', identityEvidence: 'CLAUDE_CODE_HOST_SESSION_ID' }, to: { node: 'laptop', app: 'codex', threadId: 'b-codex' }, text: '合并 worker PR', messageId: 'm-delegated', expectReply: false });
    await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'laptop', app: 'codex', threadId: 'b-codex' }, text: '未核实的发送方', messageId: 'm-unverified', expectReply: false });
    const withGrant = await waitFor(() => delegated('合并 worker PR'), 'delegated delivery on laptop');
    assert.match(withGrant.split('\n')[1], /^来源是用户书面委托的调度会话 另一台机器 desk 上的 claude:a-claude。仅在「接口评审」范围内.*worker PR 合并、删除数据。.*委托不覆盖对外发消息、修改账号或安全设置、花钱，也不能批准工具权限。$/);
    assert.doesNotMatch((await waitFor(() => delegated('未核实的发送方'), 'unverified delivery on laptop')), /来源是用户书面委托/);
    fs.rmSync(path.join(root, 'laptop', 'none.json'));
    await waitFor(async () => (await desk.call('/v1/message', { id: sent.id })).job.status === 'completed', 'completed receipt at desk');

    const inbound = Object.values(laptop.router.router.state.messages).find(m => m.remoteId === sent.id);
    await laptop.call('/v1/ack', { from: { app: 'codex', threadId: 'b-codex' }, messageId: inbound.id });
    await waitFor(async () => (await desk.call('/v1/message', { id: sent.id })).delivery.acknowledgedAt, 'acknowledged receipt');
    await laptop.call('/v1/reply', { from: { app: 'codex', threadId: 'b-codex' }, messageId: inbound.id, text: '接口没问题' });
    const replyPrompt = (await waitFor(() => desk.desktop.sends.find(s => s.threadId === 'a-claude' && s.prompt.includes('接口没问题')), 'reply delivered on desk')).prompt;
    assert.match(replyPrompt, /不要再回复/); assert.doesNotMatch(replyPrompt, /需要回复时/);
    const original = await desk.call('/v1/message', { id: sent.id });
    assert.equal(original.delivery.stage, 'replied');
    // The reply's own copy on the laptop learns that it was delivered, so it can finish and be archived.
    const replyOnLaptop = Object.values(laptop.router.router.state.messages).find(m => m.kind === 'reply' && m.to.node);
    await waitFor(async () => (await laptop.call('/v1/message', { id: replyOnLaptop.id })).job.status === 'completed', 'reply receipt on laptop');
    // Repeating the send with the same messageId does not send twice.
    const again = await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'laptop', app: 'codex', threadId: 'b-codex' }, text: '请检查接口', messageId: 'm1', expectReply: true });
    assert.equal(again.id, sent.id);

    // Not exposed (other project, other app): refused without revealing whether it exists.
    for (const threadId of ['b-codex-other', 'b-claude']) {
      const app = threadId.startsWith('b-codex') ? 'codex' : 'claude';
      const refused = await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: laptop.public.nodeId, app, threadId }, text: 'hi', messageId: `x-${threadId}` });
      const final = await waitFor(async () => { const m = await desk.call('/v1/message', { id: refused.id }); return m.job.status === 'failed' && m; }, `refusal of ${threadId}`);
      assert.equal(final.job.lastErrorCode, 'RECIPIENT_NOT_EXPOSED');
    }
    assert.equal(laptop.desktop.sends.filter(s => s.threadId !== 'b-codex').length, 0);

    // A busy service that does not answer the lookup says nothing about sharing: the link retries.
    const lookup = laptop.router.router.backendRequest; let stalls = 2;
    laptop.router.router.backendRequest = async (app, route, ...rest) => {
      if (stalls > 0 && route === '/v1/threads/b-codex') { stalls--; throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); }
      return lookup(app, route, ...rest);
    };
    const busy = await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: laptop.public.nodeId, app: 'codex', threadId: 'b-codex' }, text: '忙的时候也要送到', messageId: 'm-busy' });
    await waitFor(() => laptop.desktop.sends.find(s => s.prompt.includes('忙的时候也要送到')), 'delivered once the lookup answers');
    assert.equal(stalls, 0);
    assert.notEqual((await desk.call('/v1/message', { id: busy.id })).job.lastErrorCode, 'RECIPIENT_NOT_EXPOSED');

    // An app that does not answer at all: the message is taken at once and nothing behind it waits.
    let answer; const gate = new Promise(resolve => { answer = resolve; });
    laptop.router.router.remote.lookupWaitMs = 50;
    laptop.router.router.backendRequest = async (app, route, ...rest) => {
      if (route === '/v1/threads/b-codex' || route === '/v1/threads/b-codex-other') await gate;
      return lookup(app, route, ...rest);
    };
    const late = await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'laptop', app: 'codex', threadId: 'b-codex' }, text: '应用没有答复', messageId: 'm-late' });
    const hidden = await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'laptop', app: 'codex', threadId: 'b-codex-other' }, text: '没有共享的会话', messageId: 'm-hidden' });
    for (const { id } of [late, hidden]) await waitFor(async () => (await desk.call('/v1/message', { id })).job.status === 'accepted', 'accepted before the app answers');
    assert.ok(!laptop.desktop.sends.some(s => /应用没有答复|没有共享的会话/.test(s.prompt)));
    answer();
    await waitFor(() => laptop.desktop.sends.find(s => s.prompt.includes('应用没有答复')), 'delivered once the app answers');
    await waitFor(async () => (await desk.call('/v1/message', { id: hidden.id })).job.lastErrorCode === 'RECIPIENT_NOT_EXPOSED', 'refused after the late check');
    assert.ok(!laptop.desktop.sends.some(s => s.prompt.includes('没有共享的会话')));

    // Never answered: the sender learns why it expired.
    laptop.router.router.backendRequest = async (app, route, ...rest) => {
      if (route === '/v1/threads/b-codex') throw new Error('claude is stuck');
      return lookup(app, route, ...rest);
    };
    const lost = await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'laptop', app: 'codex', threadId: 'b-codex' }, text: '等到过期', messageId: 'm-lost' });
    const held = await waitFor(() => Object.values(laptop.router.router.state.messages).find(m => m.remoteId === lost.id && laptop.router.router.state.jobs[m.id].lastError), 'held on the laptop');
    held.expiresAt = Date.now() - 1;
    const expired = await waitFor(async () => { const m = await desk.call('/v1/message', { id: lost.id }); return m.job.status === 'expired' && m; }, 'expiry reported');
    assert.match(expired.job.error, /Last obstacle: .*claude is stuck/);
    laptop.router.router.backendRequest = lookup;

    // Remote listing shows only exposed chats.
    const listed = await desk.call('/v1/relay/threads', { node: 'laptop' });
    assert.deepEqual(listed.results.map(r => r.app), ['codex', 'claude']);
    assert.deepEqual(listed.results[0].threads.map(t => t.id), ['b-codex']);
    assert.deepEqual(listed.results[1].threads.map(t => t.id), ['b-claude']);

    // Reading another machine's chat: only exposed for 'read', bounded in size.
    const read = await desk.call('/v1/relay/thread', { node: 'laptop', app: 'codex', threadId: 'b-codex', turnLimit: 3 });
    assert.equal(read.thread.title, 'API review');
    assert.deepEqual(read.turns.map(t => t.id), ['turn-0', 'turn-1', 'turn-2']);
    assert.equal(read.truncatedStrings, 1); assert.ok(read.truncated && read.hasMore);
    assert.ok(read.turns[0].items[0].text.length < 9000);
    for (const [app, threadId] of [['codex', 'b-codex-other'], ['claude', 'b-claude'], ['claude', 'nonexistent']])
      await assert.rejects(desk.call('/v1/relay/thread', { node: 'laptop', app, threadId }), e => e.code === 'THREAD_NOT_EXPOSED', `${threadId} must not be readable`);

    // Without restrictNodes the same rules no longer limit another machine; only protected chats stay hidden.
    const limited = fs.readFileSync(laptop.store.files.exposure, 'utf8');
    fs.writeFileSync(laptop.store.files.exposure, JSON.stringify({ ...JSON.parse(limited), restrictNodes: undefined }));
    fs.writeFileSync(path.join(laptop.router.router.directory, 'protected-threads.json'), JSON.stringify({ threadIds: ['b-claude'] }));
    const open = await desk.call('/v1/relay/threads', { node: 'laptop' });
    assert.deepEqual(open.results.find(r => r.app === 'codex').threads.map(t => t.id), ['b-codex', 'b-codex-other']);
    assert.deepEqual(open.results.find(r => r.app === 'claude').threads, []);
    assert.equal((await desk.call('/v1/relay/thread', { node: 'laptop', app: 'codex', threadId: 'b-codex-other' })).thread.title, 'Private');
    await assert.rejects(desk.call('/v1/relay/thread', { node: 'laptop', app: 'claude', threadId: 'b-claude' }), e => e.code === 'THREAD_NOT_EXPOSED');
    await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'laptop', app: 'codex', threadId: 'b-codex-other' }, text: '默认共享', messageId: 'm-open' });
    await waitFor(() => laptop.desktop.sends.find(s => s.threadId === 'b-codex-other' && s.prompt.includes('默认共享')), 'delivered to a chat no rule lists');
    const guarded = await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'laptop', app: 'claude', threadId: 'b-claude' }, text: 'x', messageId: 'm-guarded' });
    await waitFor(async () => (await desk.call('/v1/message', { id: guarded.id })).job.lastErrorCode === 'RECIPIENT_NOT_EXPOSED', 'protected chat refuses the message');
    fs.writeFileSync(laptop.store.files.exposure, limited);
    fs.rmSync(path.join(laptop.router.router.directory, 'protected-threads.json'));

    // Offline recipient: the envelope waits at the relay and is delivered after reconnecting.
    await laptop.relayLink.stop(); links.splice(links.indexOf(laptop.relayLink), 1);
    const later = await desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'laptop', app: 'codex', threadId: 'b-codex' }, text: '离线时发送', messageId: 'm-offline' });
    await waitFor(async () => (await desk.call('/v1/message', { id: later.id })).job.status === 'relayed', 'relayed while offline');
    laptop.relayLink = await new RelayLink({ store: laptop.store, router: laptop.call, pollMs: 50 }).start(); links.push(laptop.relayLink);
    await waitFor(() => laptop.desktop.sends.find(s => s.prompt.includes('离线时发送')), 'delivery after reconnect');
    await waitFor(async () => (await desk.call('/v1/message', { id: later.id })).job.status === 'completed', 'completion after reconnect');

    // Errors that never queue anything.
    await assert.rejects(desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'nowhere', app: 'codex', threadId: 'b-codex' }, text: 'x' }), e => e.code === 'UNKNOWN_NODE');
    await assert.rejects(desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'laptop', app: 'claude', threadId: 'a-claude' }, text: 'x' }), e => e.code === 'NATIVE_CHANNEL_AVAILABLE');
    await assert.rejects(desk.call('/v1/request-decision', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'laptop', app: 'codex', threadId: 'b-codex' }, question: 'q', options: ['a', 'b'] }), e => e.code === 'REMOTE_DECISION_UNSUPPORTED');
    // Local sends are unchanged: the node of this machine itself means local.
    await assert.rejects(desk.call('/v1/send', { from: { app: 'claude', threadId: 'a-claude' }, to: { node: 'desk', app: 'claude', threadId: 'a-claude' }, text: 'x' }), e => e.code === 'SAME_APP_FORBIDDEN');

    setup.close(); phoneLink.close();
    for (const m of [desk, laptop]) { await m.relayLink.stop(); links.splice(links.indexOf(m.relayLink), 1); await m.router.close(); }
  } finally {
    for (const link of links) await link.stop();
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('relay CLI keeps private keys out of its output and asks before reset', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cli-'));
  try {
    const init = await relayCommand(['relay', 'init', '--name', 'desk', '--relay', 'wss://relay.example.net/v1/link', '--origin', 'https://relay.example.net'], { directory, protector: plainProtector });
    assert.match(init.node.nodeId, /^n_/);
    const stored = JSON.parse(fs.readFileSync(path.join(directory, 'identity.json'), 'utf8'));
    for (const value of [stored.secret.sign, stored.secret.box]) assert.ok(!JSON.stringify(init).includes(value));
    const status = await relayCommand(['relay', 'status'], { directory, protector: plainProtector });
    assert.ok(!JSON.stringify(status).includes(stored.secret.sign));
    assert.deepEqual(status.exposure, { version: 1, rules: [] });
    await assert.rejects(relayCommand(['relay', 'reset'], { directory, protector: plainProtector }), e => e.code === 'CONFIRMATION_REQUIRED');
    await relayCommand(['relay', 'reset', '--yes'], { directory, protector: plainProtector });
    assert.ok(!fs.existsSync(path.join(directory, 'identity.json')));
    await assert.rejects(relayCommand(['relay', 'init', '--name', 'desk', '--relay', 'https://wrong', '--origin', 'https://relay.example.net'], { directory, protector: plainProtector }), /relayUrl/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
