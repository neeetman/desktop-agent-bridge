import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const consoleRoot = new URL('../../src/console/', import.meta.url);
const Space = require('../../src/console/space-model.js');

const NODE = 'n_abcdefghijklmnopqrstuvwxyz';
const NOW = Date.parse('2026-12-19T11:00:00Z');
const local = (app, threadId) => ({app, threadId});
const remote = (app, threadId) => ({node: NODE, app, threadId});
const row = (id, from, to, stage, extra = {}) => ({id, from, to, stage, createdAt: '2026-12-19T10:00:0' + (id.length % 10) + 'Z', ...extra});

test('a message stands where its stage puts it: sender side, relay gate, remote edge, recipient', () => {
  const out = (stage, extra) => Space.stagePosition(row('m', local('claude', 'a'), remote('codex', 'b'), stage, extra));
  assert.ok(out('queued').t < out('dispatching').t);
  assert.equal(out('relayed').t, 0.5);
  assert.ok(out('accepted').t > 0.5 && out('accepted').t < out('delivered').t);
  assert.equal(out('failed', {errorCode: 'RECIPIENT_NOT_EXPOSED'}).t, out('accepted').t, 'a refusal by the other machine stops at its edge');
  assert.equal(out('failed').t, 0.5, 'an unexplained cross-machine failure stops at the relay');
  assert.equal(out('failed').tone, 'bad');
  for (const done of ['acknowledged', 'replied', 'expired']) assert.equal(out(done), null, done);
  assert.equal(out('failed', {review: 'checked by owner'}), null, 'reviewed messages no longer ask for attention');
});

test('machines become zones, sessions sit in their app dock and cross-machine flows pass the gate', () => {
  const rows = [
    row('m1', local('claude', 'local_aaaa1111-x'), local('codex', 'cx-1'), 'dispatching'),
    row('m2', local('claude', 'local_aaaa1111-x'), remote('codex', 'r-1'), 'relayed'),
    row('m3', remote('codex', 'r-1'), local('claude', 'local_aaaa1111-x'), 'acknowledged'),
    row('m4', {app: 'bridge'}, local('claude', 'local_aaaa1111-x'), 'delivered'),
  ];
  const model = Space.build({width: 1200, height: 640, rows, now: NOW, apps: [{id: 'codex'}, {id: 'claude'}, {id: 'deepseek'}],
    nodes: [{nodeId: NODE, name: 'laptop', online: true}], workers: [{app: 'codex', threadId: 'cx-idle'}]});
  assert.deepEqual(model.docks.map(dock => dock.app), ['codex', 'claude', 'deepseek']);
  const seats = dock => model.docks.find(item => item.app === dock).chips.map(chip => chip.threadId);
  assert.deepEqual(seats('claude'), ['local_aaaa1111-x']);
  assert.deepEqual(seats('codex').sort(), ['cx-1', 'cx-idle'], 'a live MCP worker has a seat before it has messages');
  assert.deepEqual(model.zones.map(zone => [zone.name, zone.chips.map(chip => chip.threadId)]), [['laptop', ['r-1']]]);

  const cross = model.flows.find(flow => flow.cross);
  assert.equal(cross.count, 2, 'both directions between two sessions share one line');
  assert.equal(cross.tone, 'remote');
  assert.equal(cross.packets.length, 1, 'only the message still on its way is marked');
  assert.equal(cross.packets[0].x, model.gate.x, 'a message handed to the relay stands on the gate');
  assert.deepEqual(cross.packets[0].ids, ['m2']);
  assert.ok(model.flows.some(flow => flow.ends.includes('router')), 'bridge notifications start at the router');
  const inside = (point, box) => point.x >= box.x && point.x <= box.x + box.w && point.y >= box.y && point.y <= box.y + box.h;
  for (const chip of model.docks.flatMap(dock => dock.chips)) assert.ok(inside({x: chip.x, y: chip.y}, model.local), 'local sessions stay in the local zone');
  for (const chip of model.zones[0].chips) assert.ok(chip.x > model.gate.x, 'remote sessions are beyond the gate');
});

test('more sessions than a dock can hold collapse into one seat that keeps their flows and counts', () => {
  const rows = Array.from({length: 40}, (_, i) => row('m' + i, local('claude', 'thread-' + i), local('codex', 'cx-1'), i === 39 ? 'queued' : 'acknowledged'));
  const model = Space.build({width: 900, height: 420, rows, now: NOW, apps: [{id: 'codex'}, {id: 'claude'}], nodes: []});
  const claude = model.docks.find(dock => dock.app === 'claude');
  assert.ok(claude.more, 'overflow seat exists');
  assert.equal(claude.chips.length + claude.more.count, 40);
  assert.equal(claude.chips[0].threadId, 'thread-39', 'the session with a message on its way comes first');
  assert.equal(model.flows.reduce((sum, flow) => sum + flow.count, 0), 40, 'every message is still on some line');
  assert.ok(model.ghost, 'without other machines the remote column is an invitation, not a zone');
});

test('a long history stays out of the picture: only sessions and lines that matter now are drawn', () => {
  const old = (id, from, to, stage) => ({...row(id, from, to, stage), createdAt: '2026-11-02T08:00:00Z'});
  const rows = [
    ...Array.from({length: 30}, (_, i) => old('h' + i, local('claude', 'old-' + i), local('codex', 'cx-old-' + (i % 5)), 'acknowledged')),
    row('live', local('claude', 'now-1'), local('codex', 'cx-now'), 'dispatching'),
    old('lost', local('claude', 'old-3'), local('codex', 'cx-old-3'), 'unknown'),
    old('waiting', local('codex', 'cx-old-1'), local('claude', 'old-7'), 'delivered'),
  ];
  const model = Space.build({width: 1200, height: 640, rows, now: NOW, apps: [{id: 'codex'}, {id: 'claude'}], nodes: []});
  const claude = model.docks.find(dock => dock.app === 'claude');
  assert.deepEqual(claude.chips.map(chip => chip.threadId), ['now-1', 'old-3', 'old-7'], 'on its way, to check, unread: in that order');
  assert.equal(claude.chips[2].unread, 1, 'a delivered message is counted at its recipient');
  assert.equal(claude.more.count, 28, 'idle sessions from weeks ago share one seat');
  assert.equal(model.sessions, 37);
  const loud = model.flows.filter(flow => !flow.quiet);
  assert.deepEqual(loud.map(flow => flow.tone).sort(), ['bad', 'wire']);
  assert.equal(model.flows.flatMap(flow => flow.packets).length, 2, 'no mark for delivered or read messages');
  assert.ok(model.flows.some(flow => flow.quiet && flow.unread === 1));
  const idle = Space.build({width: 1200, height: 640, now: NOW, apps: [{id: 'claude'}], nodes: [],
    rows: Array.from({length: 9}, (_, i) => old('q' + i, local('claude', 'c-' + i), {app: 'bridge'}, 'acknowledged'))});
  assert.equal(idle.docks[0].chips.length, 3, 'an app with nothing current still shows its latest sessions');
});

test('the stage belt puts every unfinished or failed message in exactly one cell', () => {
  const rows = [
    row('a', local('claude', '1'), local('codex', '2'), 'queued'), row('b', local('claude', '1'), local('codex', '2'), 'awaiting_ack'),
    row('c', local('claude', '1'), remote('codex', '3'), 'relayed'), row('d', local('claude', '1'), remote('codex', '3'), 'accepted'),
    row('e', local('claude', '1'), local('codex', '2'), 'delivered'), row('f', local('claude', '1'), local('codex', '2'), 'replied'),
    row('g', local('claude', '1'), local('codex', '2'), 'unknown'), row('h', local('claude', '1'), local('codex', '2'), 'failed', {review: 'ok'}),
  ];
  const belt = Space.belt(rows);
  assert.deepEqual(belt.map(cell => [cell.key, cell.count]), [['waiting', 1], ['dispatching', 1], ['relayed', 1], ['accepted', 1], ['delivered', 1], ['read', 1], ['issue', 1]]);
  assert.deepEqual(Space.BELT.flatMap(cell => cell.stages).filter((stage, i, all) => all.indexOf(stage) !== i), [], 'no stage belongs to two cells');
  for (const stage of Space.PENDING) assert.ok(Space.BELT.some(cell => cell.stages.includes(stage)), stage + ' has a cell');
});

function rendererFixture(bridge) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {value: '', textContent: '', innerHTML: '', hidden: false, dataset: {},
      classList: {toggle() {}, add() {}, remove() {}}, style: {setProperty() {}}, setAttribute() {}, addEventListener() {},
      scrollTo() {}, scrollIntoView() {}, querySelectorAll: () => [], querySelector: selector => element(id + selector)});
    return elements.get(id);
  };
  const context = {document: {hidden: false, getElementById: element, querySelector: element, querySelectorAll: () => [], addEventListener() {}},
    setInterval() {}, setTimeout() {}, clearTimeout() {}, window: {scrollTo() {}, bridge: {
      loginStartup: async () => false, onMaximized() {}, windowAction: async () => false, theme: async () => ({}),
      canaryWatch: async () => ({enabled: false, attempts: {}}), maintenance: async () => null, ...bridge}}};
  vm.createContext(context);
  for (const file of ['space-model.js', 'renderer.js'])
    vm.runInContext(fs.readFileSync(new URL(file, consoleRoot), 'utf8') + (file === 'renderer.js' ? '\nglobalThis.api={select,page,state};' : ''), context);
  return {element, api: () => context.api};
}

test('the console opens on the space and explains a selected message where it stands', async () => {
  const rows = [
    {id: 'msg-1', callerId: 'build-on-laptop', kind: 'message', from: local('claude', 'local_aaaa1111-x'), to: remote('codex', 'r-1'), stage: 'relayed', jobStatus: 'relayed', createdAt: new Date().toISOString(), crossNode: true},
    {id: 'msg-2', callerId: 'plan', kind: 'message', from: local('codex', 'cx-1'), to: local('claude', 'local_aaaa1111-x'), stage: 'unknown', jobStatus: 'unknown', createdAt: new Date().toISOString()},
  ];
  const f = rendererFixture({
    reviewMessage: async () => ({ok: true}), deleteMessage: async () => ({deleted: 0}),
    queue: async () => ({messages: rows}),
    desktops: async () => ({apps: {codex: {phase: 'attached', profileId: 'codex-test', capabilities: ['read'], runningBuild: {pid: 1}}}, profiles: [], workers: []}),
    relay: async () => ({phase: 'connected', self: {nodeId: 'n_self', name: 'desk'}, relayHost: 'relay.example', nodes: [{nodeId: NODE, name: 'laptop', online: true}], online: 1,
      exposure: {revision: 'absent', rules: [], error: null, protectedCount: 0}}),
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.element('sheet').hidden, true, 'no page covers the space on start');
  const space = f.element('space').innerHTML;
  assert.match(space, /data-session="\|claude\|local_aaaa1111-x"/);
  assert.match(space, new RegExp('data-node="' + NODE + '"'));
  assert.match(space, /class="packet remote moving[^"]*" data-id="msg-1"/, 'the relayed message is marked on its line');
  assert.match(space, /class="packet bad[^"]*" data-id="msg-2"/);
  assert.equal((space.match(/class="flow /g) ?? []).length, 2, 'only the two lines with something on them are drawn');
  assert.match(f.element('lamps').innerHTML, /中继<\/span><b>1 \/ 1 台在线/);
  assert.match(f.element('belt').innerHTML, /data-stage="relayed"[^>]*><span>已交给中继<\/span><b>1/);
  assert.match(f.element('inspector').innerHTML, /1 条消息结果未知或失败/);

  f.api().select({type: 'message', id: 'msg-1'});
  const inspector = f.element('inspector').innerHTML;
  assert.match(inspector, /build-on-laptop/);
  assert.match(inspector, /已交给中继/);
  assert.match(inspector, /正在等这一步/, 'the next stage is named as the one being waited for');
  assert.match(f.element('space').innerHTML, /class="flow remote live lit"/, 'the line the message travels is lit');
  assert.match(f.element('space').innerHTML, /class="seat[^"]* dim"|class="dock [^"]* dim"/, 'unrelated places step back');

  f.api().select({type: 'message', id: 'msg-2'});
  assert.match(f.element('inspector').innerHTML, /停在这里/);
  assert.doesNotMatch(f.element('inspector').innerHTML, /data-delete/, 'a message with an unknown outcome cannot be deleted from the console');

  assert.match(f.element('inspector').innerHTML, /<form class="review" data-review="msg-2">/, 'the owner can record a conclusion');
  assert.match(f.element('inspector').innerHTML, /value="confirmed_delivered"[\s\S]*value="confirmed_not_delivered"[\s\S]*value="ignored"/);
  assert.match(f.element('inspector').innerHTML, /不会重发或重放/);
  rows[1].review = '已确认没有送达：目标会话里没有'; rows[1].reviewOutcome = 'confirmed_not_delivered';
  f.api().select({type: 'message', id: 'msg-2'});
  assert.match(f.element('inspector').innerHTML, /data-delete="msg-2"/, 'a reviewed unknown message can be deleted');
  assert.match(f.element('inspector').innerHTML, /data-review-archive="msg-2"[\s\S]*data-review-clear="msg-2"/);
  assert.doesNotMatch(f.element('inspector').innerHTML, /<form class="review"/);

  f.api().page('messages');
  assert.equal(f.element('sheet').hidden, false, 'management pages are sheets over the space');
  assert.match(f.element('rows').innerHTML, /data-id="msg-1"/);
});

test('the sidecar answers console calls, relays owner questions and refuses unknown methods', async () => {
  const {PassThrough} = await import('node:stream');
  const {createHost} = require('../../src/console/host.cjs');
  const input = new PassThrough(), output = new PassThrough(), lines = [];
  let buffered = '';
  output.on('data', chunk => { buffered += chunk; const parts = buffered.split('\n'); buffered = parts.pop(); lines.push(...parts.map(JSON.parse)); });
  const next = async () => { for (let i = 0; i < 50 && !lines.length; i++) await new Promise(setImmediate); return lines.shift(); };
  let shell;
  const host = createHost(input, output, {
    echo: async (...args) => args,
    risky: async () => (await shell.confirm('删除？', '细节')) ? 'done' : 'cancelled',
    broken: async () => { throw Error('router offline'); },
  });
  shell = host.shell;
  input.write('not json\n{"id":1,"method":"echo","args":["a",2]}\n');
  assert.deepEqual(await next(), {id: 1, result: ['a', 2]});
  input.write('{"id":2,"method":"constructor"}\n{"id":3,"method":"broken"}\n');
  assert.deepEqual(await next(), {id: 2, error: 'Unknown console method'});
  assert.deepEqual(await next(), {id: 3, error: 'router offline'});
  input.write('{"id":4,"method":"risky"}\n');
  assert.deepEqual(await next(), {ask: 1, op: 'confirm', title: '删除？', detail: '细节'});
  input.write('{"answer":1,"value":"yes"}\n');
  assert.deepEqual(await next(), {id: 4, result: 'cancelled'}, 'only a literal true is a confirmation');
  input.write('{"id":5,"method":"risky"}\n');
  assert.equal((await next()).ask, 2);
  input.end();
  assert.deepEqual(await next(), {id: 5, result: 'cancelled'}, 'a shell that goes away has not confirmed');
  shell.notify('标题', '正文');
  assert.deepEqual(await next(), {op: 'notify', title: '标题', body: '正文'});
});

test('both shells expose the same bridge and neither hands the page a credential', () => {
  const methods = source => [...source.matchAll(/^\s+(\w+): (?:\(|\w+ =>)/gm)].map(match => match[1]).sort();
  const electron = fs.readFileSync(new URL('preload.cjs', consoleRoot), 'utf8');
  const tauri = fs.readFileSync(new URL('bridge-tauri.js', consoleRoot), 'utf8');
  const bridge = tauri.slice(tauri.indexOf('window.bridge = {'), tauri.indexOf('// The frameless window'));
  assert.deepEqual(methods(bridge), methods(electron));
  const host = fs.readFileSync(new URL('../console-shell/src/main.rs', consoleRoot), 'utf8');
  const allowed = /const METHODS: &\[&str\] = &\[([\s\S]*?)\];/.exec(host)[1].match(/"[\w-]+"/g).map(JSON.parse).sort();
  const core = require('../../src/console/console-core.cjs');
  assert.deepEqual(allowed, Object.keys(core.handlers).sort(), 'the host forwards exactly the methods the core serves');
  assert.doesNotMatch(host, /connection\.json|Authorization|Bearer|TcpListener|bind\(/, 'the host reads no token and opens no port');
  assert.doesNotMatch(tauri, /fetch\(|XMLHttpRequest|WebSocket/);
});

test('the shell hands the renderer only a look: accent colour, material and theme', () => {
  const main = fs.readFileSync(new URL('main.cjs', consoleRoot), 'utf8');
  const look = /function systemLook\(\) \{([\s\S]*?)\n\}/.exec(main)[1];
  assert.match(look, /return \{ accent, material, dark: nativeTheme\.shouldUseDarkColors \};/);
  assert.doesNotMatch(look, /token|connection|read\(/);
  assert.match(main, /bind\("system", systemLook\);/);
  const preload = fs.readFileSync(new URL('preload.cjs', consoleRoot), 'utf8');
  assert.match(preload, /system: \(\) => ipcRenderer\.invoke\("bridge:system"\)/);
});
