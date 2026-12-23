import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {validateExposure} from '../../src/relay/exposure.mjs';

const require = createRequire(import.meta.url);
const consoleDir = fileURLToPath(new URL('../../src/console/', import.meta.url));
const view = require(path.join(consoleDir, 'relay-view.cjs'));

const SELF = 'n_' + 'a'.repeat(26), LAPTOP = 'n_' + 'b'.repeat(26), SERVER = 'n_' + 'c'.repeat(26);
const nodesReply = (extra = {}) => ({configured: true, connected: true, self: {nodeId: SELF, name: 'desk'}, meshId: 'm_1', rosterVersion: 3, updatedAt: '2026-12-16T08:00:00.000Z',
  nodes: [{nodeId: LAPTOP, name: 'laptop', online: false}, {nodeId: SERVER, name: 'server', online: true}], ...extra});

test('relay phase follows init, enroll, link and relay connection in order', () => {
  const now = 1_000_000, identity = {nodeId: SELF, name: 'desk'};
  assert.equal(view.summarizeRelay({now}).phase, 'not_initialized');
  assert.equal(view.summarizeRelay({identity, config: {relayOrigin: 'https://gmhax.top:8443', meshId: null}, now}).phase, 'not_enrolled');
  const joined = {identity, config: {relayOrigin: 'https://gmhax.top:8443', meshId: 'm_1'}, now};
  assert.equal(view.summarizeRelay({...joined, nodes: {configured: false, nodes: []}}).phase, 'link_stopped');
  assert.equal(view.summarizeRelay({...joined, nodes: {configured: false, nodes: []}, heartbeat: {time: now - 5000}}).phase, 'link_starting');
  const reported = view.summarizeRelay({...joined, nodes: {configured: true, connected: true, self: {nodeId: 'n_self', name: 'desk'}, nodes: [{nodeId: LAPTOP, name: 'lab', online: true, apps: {codex: {ok: true, running: false}, claude: {ok: true}}}]}, heartbeat: {time: now}});
  assert.deepEqual(reported.nodes.find(node => node.nodeId === LAPTOP).apps, {codex: {ok: true, running: false}, claude: {ok: true}}, 'the board learns which apps are open there');
  assert.equal(view.summarizeRelay({...joined, nodesError: Error('HTTP 404'), heartbeat: {time: now - 120000}}).phase, 'link_stopped');
  assert.equal(view.summarizeRelay({...joined, nodes: nodesReply({connected: false})}).phase, 'offline');
  const live = view.summarizeRelay({...joined, nodes: nodesReply()});
  assert.equal(live.phase, 'connected');
  assert.equal(live.relayHost, 'gmhax.top:8443');
  assert.deepEqual(live.nodes.map(node => [node.name, node.online]), [['server', true], ['laptop', false]]);
  assert.equal(live.online, 1);
  assert.equal(live.rosterVersion, 3);
});

test('relay summary never carries key material, tokens or the relay URL path', () => {
  const summary = view.summarizeRelay({
    identity: {public: {nodeId: SELF, name: 'desk', signPub: 'SIGNPUB', boxPub: 'BOXPUB'}, secret: {sign: 'SECRET', box: 'SECRET'}},
    config: {relayUrl: 'wss://gmhax.top:8443/v1/link?token=TOKEN', relayOrigin: 'https://gmhax.top:8443', meshId: 'm_1'},
    nodes: nodesReply({token: 'TOKEN'}), exposure: {version: 1, rules: []}, exposureRaw: '{"version":1,"rules":[]}',
  });
  const text = JSON.stringify(summary);
  for (const secret of ['SECRET', 'SIGNPUB', 'BOXPUB', 'TOKEN', '/v1/link']) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(summary.self, {nodeId: SELF, name: 'desk'});
});

test('an unreadable exposure list is reported instead of shown as empty rules', () => {
  const summary = view.summarizeRelay({identity: {nodeId: SELF, name: 'desk'}, exposureRaw: '{oops', exposureError: Error('Unexpected token')});
  assert.deepEqual(summary.exposure.rules, []);
  assert.match(summary.exposure.error, /Unexpected token/);
  assert.notEqual(summary.exposure.revision, 'absent');
  assert.equal(view.summarizeRelay({}).exposure.revision, 'absent');
});

test('exposure drafts from the form are trimmed, deduplicated and checked by validateExposure', () => {
  const config = view.normalizeExposureDraft({rules: [
    {peers: [' laptop ', 'laptop', ''], app: 'codex', allow: ['message', 'list', 'list'], threads: [''], projects: ['D:/work/api ']},
  ]}, validateExposure);
  assert.deepEqual(config, {version: 1, rules: [{peers: ['laptop'], app: 'codex', allow: ['message', 'list'], projects: ['D:/work/api']}]});
  assert.throws(() => view.normalizeExposureDraft({rules: [{peers: ['*'], app: 'codex', allow: ['message']}]}, validateExposure), /list threads or projects/);
  assert.throws(() => view.normalizeExposureDraft({rules: [{peers: ['*'], app: 'codex', allow: ['decision'], threads: ['t1']}]}, validateExposure), /allow must list/);
  assert.throws(() => view.normalizeExposureDraft({rules: [{peers: [], app: 'codex', allow: ['list'], threads: ['t1']}]}, validateExposure), /peers must list/);
  assert.throws(() => view.normalizeExposureDraft(null, validateExposure), /version:1/);
});

test('read is an exposure action: kept from the form, ordered and described', () => {
  const config = view.normalizeExposureDraft({rules: [
    {peers: ['laptop'], app: 'claude', allow: ['message', 'read', 'read'], threads: ['local_1']},
    {peers: ['*'], app: 'codex', allow: ['read'], projects: ['D:/work/api']},
  ]}, validateExposure);
  assert.deepEqual(config.rules.map(rule => rule.allow), [['message', 'read'], ['read']]);
  assert.deepEqual(config.rules.map(view.describeRule), ['laptop 可读取、投递 claude 的 1 个会话', '所有节点可读取 codex 的 1 个项目']);
  assert.deepEqual(view.ACTION_ORDER, ['list', 'read', 'message']);
  assert.throws(() => view.normalizeExposureDraft({rules: [{peers: ['*'], app: 'codex', allow: ['write'], threads: ['t1']}]}, validateExposure), /allow must list any of "list", "read", "message"/);
  // A read-only rule round-trips through the summary shown to the renderer.
  const summary = view.summarizeRelay({identity: {nodeId: SELF, name: 'desk'}, exposure: config, exposureRaw: JSON.stringify(config)});
  assert.deepEqual(summary.exposure.rules[1], {peers: ['*'], app: 'codex', allow: ['read'], projects: ['D:/work/api']});
  const change = view.exposureChangeSummary({version: 1, rules: [{peers: ['*'], app: 'codex', allow: ['list'], projects: ['D:/work/api']}]}, config);
  assert.deepEqual([change.added, change.removed], [2, 1]);
});

test('the renderer offers exactly the exposure actions validateExposure accepts', () => {
  const source = fs.readFileSync(path.join(consoleDir, 'renderer.js'), 'utf8');
  const block = /const EXPOSURE_ACTIONS = \[([\s\S]*?)\n\];/.exec(source)[1];
  const actions = [...block.matchAll(/\["(\w+)", tr\("([^"]+)"\), tr\("([^"]+)"\)\]/g)].map(([, key, label, note]) => ({key, label, note}));
  assert.deepEqual(actions.map(action => action.key), view.ACTION_ORDER);
  for (const {key} of actions) assert.doesNotThrow(() => validateExposure({version: 1, rules: [{peers: ['*'], app: 'codex', allow: [key], threads: ['t1']}]}), key);
  assert.deepEqual(actions.find(action => action.key === 'read'), {key: 'read', label: '读取', note: '对方可读取该会话最近最多 20 轮'});
});

test('the save confirmation lists added and removed rules in plain words', () => {
  const before = {version: 1, rules: [{peers: ['*'], app: 'claude', allow: ['message'], threads: ['t1']}]};
  const after = {version: 1, rules: [{peers: ['laptop'], app: 'codex', allow: ['list', 'message'], projects: ['D:/work/api']}]};
  const change = view.exposureChangeSummary(before, after);
  assert.equal(change.added, 1);
  assert.equal(change.removed, 1);
  assert.deepEqual(change.lines, ['+ laptop 可列出、投递 codex 的 1 个项目', '− 所有节点可投递 claude 的 1 个会话']);
  assert.deepEqual(view.exposureChangeSummary(after, after).lines, ['规则内容没有变化']);
});

test('queue rows gain node names, remote origin and failure codes', () => {
  const rows = view.annotateQueue([
    {id: 'in', stage: 'delivered', from: {node: LAPTOP, app: 'claude', threadId: 'x'}, to: {app: 'codex', threadId: 'y'}, reason: null},
    {id: 'out', stage: 'failed', from: {app: 'codex', threadId: 'y'}, to: {node: SERVER, app: 'claude', threadId: 'z'}, reason: 'Recipient node refused the message (RECIPIENT_NOT_EXPOSED)'},
    {id: 'local', stage: 'queued', from: {app: 'codex', threadId: 'y'}, to: {app: 'claude', threadId: 'z'}, reason: 'busy', faultCode: 'CODEX_WINDOW_CLOSED'},
  ], nodesReply());
  assert.deepEqual([rows[0].crossNode, rows[0].remoteOrigin, rows[0].fromNodeName], [true, true, 'laptop']);
  assert.deepEqual([rows[1].crossNode, rows[1].toNodeName, rows[1].errorCode, rows[1].remoteOrigin], [true, 'server', 'RECIPIENT_NOT_EXPOSED', undefined]);
  assert.deepEqual([rows[2].crossNode, rows[2].errorCode], [false, 'CODEX_WINDOW_CLOSED']);
  // Without a router roster (older router, link down) rows still mark the remote side.
  const [bare] = view.annotateQueue([{id: 'in', from: {node: LAPTOP, app: 'claude'}, to: {app: 'codex'}}], null);
  assert.deepEqual([bare.remoteOrigin, bare.fromNodeName], [true, null]);
});

test('message detail keeps timing and routing fields and drops the message text', () => {
  const record = {
    message: {id: 'm1', kind: 'message', text: 'PRIVATE BODY', from: {app: 'codex', threadId: 'y'}, to: {node: SERVER, app: 'claude', threadId: 'z'},
      createdAt: '2026-12-16T08:00:00.000Z', relayedAt: '2026-12-16T08:00:01.000Z', expectReply: true, expiresAt: Date.parse('2026-12-16T09:00:00.000Z')},
    job: {status: 'accepted'},
    delivery: {id: 'm1', stage: 'accepted', from: {app: 'codex', threadId: 'y'}, to: {node: SERVER, app: 'claude', threadId: 'z'}, acknowledgedAt: null, replyId: null},
  };
  const detail = view.messageDetail(record, nodesReply());
  assert.ok(!JSON.stringify(detail).includes('PRIVATE BODY'));
  assert.equal(detail.toNodeName, 'server');
  assert.deepEqual(detail.steps.map(step => [step.key, step.reached]), [['queued', true], ['relayed', true], ['accepted', true], ['delivered', false], ['acknowledged', false], ['replied', false]]);
  assert.equal(detail.steps[1].at, '2026-12-16T08:00:01.000Z');
  assert.equal(detail.expiresAt, '2026-12-16T09:00:00.000Z');

  const rejected = view.messageDetail({...record, job: {status: 'failed', lastErrorCode: 'RECIPIENT_NOT_EXPOSED'}, delivery: {...record.delivery, stage: 'failed'}}, nodesReply());
  assert.equal(rejected.errorCode, 'RECIPIENT_NOT_EXPOSED');
  assert.deepEqual(rejected.failure, {stage: 'failed', at: null});

  const inbound = view.messageDetail({message: {id: 'm2', remoteOrigin: true, fromNodeName: 'laptop', from: {node: LAPTOP, app: 'claude', threadId: 'x'}, to: {app: 'codex', threadId: 'y'}, createdAt: '2026-12-16T08:00:00.000Z', deliveredAt: '2026-12-16T08:00:02.000Z', expectReply: false},
    job: {status: 'delivered'}, delivery: {stage: 'delivered'}}, null);
  assert.equal(inbound.remoteOrigin, true);
  assert.equal(inbound.fromNodeName, 'laptop');
  assert.deepEqual(inbound.steps.map(step => step.key), ['received', 'delivered', 'acknowledged']);
});

test('relay-link and accepted stages count as pending for the tray', () => {
  for (const stage of ['relayed', 'accepted', 'queued', 'awaiting_ack']) assert.ok(view.PENDING_STAGES.includes(stage), stage);
  assert.ok(!view.PENDING_STAGES.includes('delivered'));
});

// console-core.cjs: the exposure editor writes only after validation, an unchanged base
// revision and an explicit confirmation.
function mainFixture(root, {confirmed = true} = {}) {
  const dialogs = [];
  const context = {
    __dirname: consoleDir, process, console, URL, AbortSignal, Buffer,
    fetch: async () => { throw Error('router offline'); },
    require: name => require(name.startsWith("./") ? path.join(consoleDir, name) : name), module: {},
    shell: {confirm: async (title, detail) => { dialogs.push({title, detail}); return confirmed; }},
  };
  const source = fs.readFileSync(path.join(consoleDir, 'console-core.cjs'), 'utf8').replace(
    /const root = process\.env\.DESKTOP_BRIDGE_ROOT[^\n]*\n/, `const root = ${JSON.stringify(root)};\n`);
  assert.match(source, new RegExp('const root = ' + JSON.stringify(root).replace(/[\\.]/g, '\\$&')));
  vm.runInNewContext(source + '\nattach(shell);globalThis.api={relayExposure,relayStatus,beginMaintenance,status:()=>updating};', context, {importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER});
  return {...context.api, dialogs};
}
function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'console-relay-'));
  fs.mkdirSync(path.join(root, 'src'), {recursive: true});
  for (const dir of ['relay', 'lib']) fs.cpSync(fileURLToPath(new URL(`../../src/${dir}/`, import.meta.url)), path.join(root, 'src', dir), {recursive: true});
  fs.cpSync(fileURLToPath(new URL('../../src/core/', import.meta.url)), path.join(root, 'src', 'core'), {recursive: true});
  return root;
}
// Values from the vm context come from another realm.
const plain = value => JSON.parse(JSON.stringify(value));
const draft = {version: 1, rules: [{peers: ['laptop'], app: 'codex', allow: ['message'], threads: ['t1']}]};
const readDraft = {version: 1, rules: [{peers: ['laptop'], app: 'claude', allow: ['read'], threads: ['local_1']}]};

test('saving the exposure list validates, confirms and writes atomically', async (t) => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const f = mainFixture(root);
  assert.deepEqual(plain(await f.relayExposure('validate', {rules: [{peers: ['*'], app: 'nope', allow: ['message'], threads: ['t']}]})), {ok: false, error: 'exposure rule 0: app must be codex|claude|deepseek|antigravity'});
  const checked = await f.relayExposure('validate', draft);
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.rules, ['laptop 可投递 codex 的 1 个会话']);
  const saved = await f.relayExposure('save', draft, 'absent');
  assert.equal(saved.ok, true);
  assert.equal(f.dialogs.length, 1);
  assert.match(f.dialogs[0].detail, /\+ laptop 可投递 codex/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'runtime/relay/exposure.json'), 'utf8')), draft);
  assert.equal(saved.relay.exposure.rules.length, 1);
  assert.match(fs.readFileSync(path.join(root, 'runtime/relay/audit.jsonl'), 'utf8'), /"event":"exposure.update","source":"console","rules":1/);
  assert.equal(f.status(), null);
  // A read-only rule saves and states the new wording in the confirmation.
  const revision = view.exposureRevision(fs.readFileSync(path.join(root, 'runtime/relay/exposure.json'), 'utf8'));
  const readSaved = await f.relayExposure('save', readDraft, revision);
  assert.equal(readSaved.ok, true);
  assert.match(f.dialogs[1].detail, /\+ laptop 可读取 claude 的 1 个会话/);
  assert.match(f.dialogs[1].detail, /列出、读取和投递/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'runtime/relay/exposure.json'), 'utf8')), readDraft);
  // Restricting other machines to the list, and lifting it again, are both spelled out before saving.
  const file = path.join(root, 'runtime/relay/exposure.json'), base = () => view.exposureRevision(fs.readFileSync(file, 'utf8'));
  const restricted = await f.relayExposure('save', {...readDraft, restrictNodes: true}, base());
  assert.equal(restricted.relay.exposure.restrictNodes, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).restrictNodes, true);
  assert.match(f.dialogs[2].detail, /其他机器改为只能访问清单里的会话/);
  await f.relayExposure('save', {...readDraft, restrictNodes: false}, base());
  assert.match(f.dialogs[3].detail, /其他机器改为可以访问全部会话/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), readDraft);
});

test('a stale base revision, a cancelled dialog or a running operation writes nothing', async (t) => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const file = path.join(root, 'runtime/relay/exposure.json');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, '{"version":1,"rules":[]}');
  const f = mainFixture(root);
  const conflict = await f.relayExposure('save', draft, 'absent');
  assert.deepEqual([conflict.ok, conflict.conflict], [false, true]);
  assert.equal(f.dialogs.length, 0);
  const cancelled = mainFixture(root, {confirmed: false});
  const revision = view.exposureRevision(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(plain(await cancelled.relayExposure('save', draft, revision)), {ok: false, cancelled: true});
  assert.equal(fs.readFileSync(file, 'utf8'), '{"version":1,"rules":[]}');
  await assert.rejects(f.relayExposure('save', draft, '../etc'), /Invalid exposure revision/);
  f.beginMaintenance('自动验收未知构建（最长约 17 分钟）');
  await assert.rejects(f.relayExposure('save', draft, revision), /自动验收未知构建.*开始于/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"version":1,"rules":[]}');
  assert.equal(cancelled.status(), null);
});

test('relay status reads local files without the router and hides the identity secret', async (t) => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const relay = path.join(root, 'runtime/relay');
  fs.mkdirSync(relay, {recursive: true});
  fs.writeFileSync(path.join(relay, 'identity.json'), JSON.stringify({version: 1, public: {nodeId: SELF, name: 'desk', signPub: 'SIGNPUB', boxPub: 'BOXPUB'}, secret: {protection: 'dpapi', sign: 'SECRET', box: 'SECRET'}}));
  fs.writeFileSync(path.join(relay, 'config.json'), JSON.stringify({relayUrl: 'wss://gmhax.top:8443/v1/link', relayOrigin: 'https://gmhax.top:8443', meshId: 'm_1'}));
  const status = await mainFixture(root).relayStatus();
  assert.equal(status.phase, 'link_stopped');
  assert.equal(status.self.name, 'desk');
  assert.match(status.nodesError, /ENOENT|router offline/);
  for (const secret of ['SECRET', 'SIGNPUB', 'BOXPUB']) assert.ok(!JSON.stringify(status).includes(secret));
});

test('opening a chat uses a link its app brings to the front, launched by the shell protocol handler', async () => {
  const core = require(path.join(consoleDir, 'console-core.cjs'));
  assert.equal(core.SESSION_LINKS.claude('local_7269834f-1e54-41f7-bac6-1e6600173c66'), 'claude://code/local_7269834f-1e54-41f7-bac6-1e6600173c66?source=url_external');
  assert.equal(core.SESSION_LINKS.codex('01a29810-168a-7ec3-b679-266b0d335bb4'), 'codex://threads/01a29810-168a-7ec3-b679-266b0d335bb4');
  for (const bad of ['local_a/../b', 'local_a?x=1', 'local_a&b', '']) assert.equal(core.SESSION_LINKS.claude(bad), false);
  // Claude looks a link's id up as a server session id: a chat that has one is opened by it.
  assert.equal(core.SESSION_LINKS.claude('local_7b15db30-28ad-4a57-ba48-a39d0bcfab9b', 'session_01A3wQJM8KznnUFvLyZeuakV'), 'claude://code/session_01A3wQJM8KznnUFvLyZeuakV?source=url_external');
  for (const bad of ['session_x', 'session_01A3/../b', 'https://claude.ai/code/session_01A3wQJM8KznnUFvLyZeuakV'])
    assert.equal(core.SESSION_LINKS.claude('local_7b15db30', bad), 'claude://code/local_7b15db30?source=url_external');
  assert.equal(core.SESSION_LINKS.codex('not-an-id'), false);
  // explorer.exe opened a Documents folder for these links instead of the app.
  assert.deepEqual(core.linkCommand('codex://threads/x', 'win32'), ['rundll32.exe', ['url.dll,FileProtocolHandler', 'codex://threads/x']]);
  assert.deepEqual(core.linkCommand('claude://code/x', 'darwin'), ['open', ['claude://code/x']]);
  await assert.rejects(core.handlers.threads('open', 'deepseek', 'x'), /Unsupported chat link/);
});

test('other machines\' decisions, messages to check and waiting chats join the waiting list, named by machine', () => {
  const core = require(path.join(consoleDir, 'console-core.cjs'));
  const state = (access) => ({
    access,
    decisions: [{ id: 'd1', from: { app: 'codex', threadId: 'c1', extra: 'x' }, to: { app: 'claude', threadId: 'local_a' }, askedAt: '2026-12-21T12:00:00Z', question: '先做哪个？', options: ['甲', '乙'] },
      { id: 'd2', from: { app: 'codex', threadId: 'c2' }, to: { app: 'claude', threadId: 'local_b' }, askedAt: '2026-12-21T12:01:00Z', protected: true }],
    queue: { counts: {}, attention: [{ id: 'm1', kind: 'message', stage: 'unknown', from: { app: 'claude', threadId: 'local_a' }, to: { app: 'codex', threadId: 'c1' }, at: '2026-12-21T11:00:00Z', error: 'timeout' }] },
    waiting: [{ app: 'claude', threadId: 'local_c', kind: 'input', title: '主会话', question: '用哪个分支？', options: ['main'], at: 1797850000000 }],
  });
  const rows = core.remoteRows([
    { nodeId: 'n_other', name: 'desktop-5np50jb', at: '2026-12-21T12:02:00Z', state: state('watch') },
    { nodeId: 'n_peer', name: 'lab', at: null, state: state('peer') },
    { nodeId: 'n_self', name: 'MSI', at: null, state: state('owner') },
  ], 'n_self', Date.parse('2026-12-21T12:31:30Z'));
  assert.deepEqual(rows.map(r => [r.item ?? 'waiting', r.node.name]), [['decision', 'desktop-5np50jb'], ['decision', 'desktop-5np50jb'], ['check', 'desktop-5np50jb'], ['waiting', 'desktop-5np50jb']],
    'peer-level states and this machine\'s own state add nothing');
  // A decision between chats is the asked chat's to answer: listed only after 30 minutes without an answer.
  const fresh = core.remoteRows([{ nodeId: 'n_other', name: 'desktop-5np50jb', at: null, state: state('watch') }], 'n_self', Date.parse('2026-12-21T12:30:30Z'));
  assert.deepEqual(fresh.filter(r => r.item === 'decision').map(r => r.id), ['d1']);
  // One unanswered for over a week is dropped: the chat that asked has moved on.
  const old = core.remoteRows([{ nodeId: 'n_other', name: 'desktop-5np50jb', at: null, state: state('watch') }], 'n_self', Date.parse('2026-12-28T12:00:30Z'));
  assert.deepEqual(old.filter(r => r.item === 'decision').map(r => r.id), ['d2']);
  assert.deepEqual(rows[0].from, { app: 'codex', threadId: 'c1' }, 'only app and thread of an address are kept');
  assert.deepEqual([rows[0].question, rows[0].options], ['先做哪个？', ['甲', '乙']]);
  assert.deepEqual([rows[1].protected, rows[1].question, rows[1].options], [true, null, []]);
  assert.deepEqual([rows[2].stage, rows[2].error], ['unknown', 'timeout']);
  assert.deepEqual([rows[3].app, rows[3].threadId, rows[3].awaiting.question], ['claude', 'local_c', '用哪个分支？']);
});

test('every module the console loads from outside src/console is packed with it', () => {
  const pack = fs.readFileSync(path.join(consoleDir, '../../scripts/dev/pack-console.mjs'), 'utf8');
  for (const name of fs.readdirSync(consoleDir).filter(name => name.endsWith('.cjs')))
    for (const [, folder, file] of fs.readFileSync(path.join(consoleDir, name), 'utf8').matchAll(/require\("\.\.\/(\w+)\/([\w.-]+)"\)/g))
      assert.ok(pack.includes(`"src", "${folder}", "${file}"`) && pack.includes(`"resources", "${folder}", "${file}"`), `${name} needs ${folder}/${file}`);
});
