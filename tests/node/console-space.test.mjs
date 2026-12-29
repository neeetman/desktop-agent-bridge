import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const consoleRoot = new URL('../../src/console/', import.meta.url);
const Hive = require('../../src/console/hive-model.js');
const View = require('../../src/console/hive-view.js');

const NODE = 'n_abcdefghijklmnopqrstuvwxyz';
const OTHER = 'n_zyxwvutsrqponmlkjihgfedcba';
const local = (app, threadId) => ({app, threadId});
const remote = (app, threadId, node = NODE) => ({node, app, threadId});
const row = (id, from, to, stage, extra = {}) => ({id, from, to, stage, createdAt: '2026-12-19T10:00:0' + (id.length % 10) + 'Z', ...extra});
const APPS = ['codex', 'claude', 'deepseek', 'antigravity'].map(id => ({id}));
const NODES = [{nodeId: NODE, name: 'laptop', online: true}, {nodeId: OTHER, name: 'build', online: false}];
const hexDistance = (a, b) => { const dq = a.q - b.q, dr = a.r - b.r; return (Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2; };

test('every machine is a cluster of app cells on one lattice, apart from the others', () => {
  const rows = [row('m1', local('claude', 'a'), remote('codex', 'r1'), 'relayed'), row('m2', remote('claude', 'r2', OTHER), local('codex', 'c'), 'acknowledged')];
  const model = Hive.build({rows, apps: APPS, nodes: NODES, self: {nodeId: 'n_self', name: 'desk'}, since: '2026-12-19T00:00:00Z', titles: {'claude|a': '发布前检查'}});
  assert.equal(Hive.build({rows: [{id: 'r', from: {app: 'codex', threadId: 'far', node: 'n_b'}, to: {app: 'claude', threadId: 'a'}, stage: 'queued', createdAt: '2026-12-19T01:00:00Z'}], apps: APPS, nodes: NODES, self: null, since: '2026-12-19T00:00:00Z',
    titles: {'n_b|codex|far': '远端标题', 'codex|far': '同号的本机会话'}}).sessions.find(s => s.threadId === 'far').title, '远端标题');
  const desk = model.machines.find(m => m.local);
  assert.equal(desk.name, 'desk');
  assert.deepEqual(desk.cells.map(key => key.split('|')[1]), ['codex', 'claude', 'deepseek', 'antigravity'], 'local apps keep the fixed order');
  for (const m of model.machines.filter(m => !m.local)) {
    const cells = model.cells.filter(c => c.node === m.id);
    assert.ok(cells.length > 0, m.name + ' has a cell');
    for (const c of cells) for (const d of model.cells.filter(c => !c.node)) assert.ok(hexDistance(c, d) >= 3, 'machines stay apart on the board');
  }
  const seen = new Set(model.cells.map(c => c.q + ',' + c.r));
  assert.equal(seen.size, model.cells.length, 'no two cells share a place');
  const claude = model.cells.find(c => c.key === '|claude');
  assert.equal(claude.pending, 1);
  assert.equal(claude.sessions[0].title, '发布前检查', 'local sessions carry their names');
  assert.equal(model.links.length, 2, 'one link per pair of machines that talked');
  for (const link of model.links) assert.ok(link.d.startsWith('M'), 'each link has a drawn route');
  assert.ok(model.links.find(l => l.pairs.includes([NODE + '|codex', '|claude'].sort().join('~'))).live, 'a link with a message on it is live');
});

test('messages that need a check, and unread ones, are counted where they arrived', () => {
  const rows = [row('a', local('codex', 'c'), local('claude', 'x'), 'unknown'), row('b', local('codex', 'c'), local('claude', 'x'), 'failed', {review: 'checked'}),
    row('c', local('claude', 'x'), local('codex', 'c'), 'delivered')];
  const model = Hive.build({rows, apps: APPS, nodes: [], self: null, since: '2026-12-19T00:00:00Z', titles: {}});
  const pair = model.pairs.find(p => p.id === '|claude~|codex');
  assert.equal(pair.issue, 1, 'a reviewed message no longer asks for attention');
  assert.equal(model.cells.find(c => c.key === '|codex').unread, 1);
  assert.equal(model.seams.length + model.arcs.length, 1, 'one same-machine pair is drawn once');
});

test('the camera fits the board, stays within it and changes detail with the zoom', () => {
  const model = Hive.build({rows: [], apps: APPS, nodes: NODES, self: null, since: '2026-12-19T00:00:00Z', titles: {}});
  const cam = Hive.fit(model.bounds, 900, 500);
  assert.equal(Hive.level(cam.k), 'normal');
  const far = Hive.limit({x: 1e6, y: -1e6, k: cam.k * 3}, model.bounds, 900, 500);
  assert.ok(far.x < model.bounds.x1 + 80 && far.y > model.bounds.y0 - 80, 'a long drag stops at the edge');
  assert.equal(Hive.level(0.4), 'far');
  assert.equal(Hive.level(1.6), 'near');
  const zoomed = Hive.zoomAt(cam, 450, 250, 2, 900, 500);
  assert.ok(Math.abs(zoomed.x - cam.x) < 1e-6 && Math.abs(zoomed.y - cam.y) < 1e-6, 'zooming at the centre keeps the centre');
  const out = View.render(model, {cam: {x: cam.x, y: cam.y, k: 0.4}, w: 900, h: 500, sel: null, icons: {}, apps: {}, motion: false, title: () => ''});
  assert.equal(out.level, 'far');
  assert.equal((out.markup.match(/class="hub/g) ?? []).length, model.machines.length, 'zoomed out, each machine is one hub');
  assert.doesNotMatch(out.markup, /style=/, 'the board needs no inline styles (the console CSP forbids them)');
});

function rendererFixture(bridge) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {value: '', textContent: '', innerHTML: '', hidden: false, dataset: {},
      classList: {toggle() {}, add() {}, remove() {}}, style: {setProperty() {}}, setAttribute() {}, addEventListener() {},
      scrollTo() {}, scrollIntoView() {}, querySelectorAll: () => [], querySelector: selector => element(id + selector), clientWidth: 900, clientHeight: 480,
      getBoundingClientRect: () => ({left: 0, top: 0, width: 900, height: 480})});
    return elements.get(id);
  };
  const context = {document: {hidden: false, getElementById: element, querySelector: element, querySelectorAll: () => [], addEventListener() {}},
    setInterval() {}, setTimeout() {}, clearTimeout() {}, window: {scrollTo() {}, bridge: {
      loginStartup: async () => false, onMaximized() {}, windowAction: async () => false, theme: async () => ({}),
      canaryWatch: async () => ({enabled: false, attempts: {}}), maintenance: async () => null, ...bridge}}};
  vm.createContext(context);
  for (const file of ['i18n.js', 'hive-model.js', 'hive-view.js', 'answer-card.js', 'workbench.js', 'renderer.js'])
    vm.runInContext(fs.readFileSync(new URL(file, consoleRoot), 'utf8') + (file === 'renderer.js' ? '\nglobalThis.api={select,page,state,toggleAsk};' : ''), context);
  return {element, api: () => context.api};
}

test('the workbench loads on demand and a late memory response cannot replace the selected chats', async () => {
  const calls = [], opened = [];
  let finish;
  const f = rendererFixture({
    resources: () => new Promise(resolve => { calls.push('memory'); finish = resolve; }),
    sessions: async source => {
      calls.push(source);
      return {source, limit: 50, unavailable: [], sources: [{id:'local'}, {id:'codex'}],
        rows: [{app: 'codex', title: '<script>1</script>', project: 'Alpha', threadId: 'safe-id',
          canOpen: true, status: 'active', hostId: source === 'local' ? 'local' : 'ssh:remote'},
          {app: 'claude', title: 'title', threadId: 'other', protected: true, awaiting: 'input'}]};
    },
    threads: async (...args) => { if (args[0] === 'open-indexed') opened.push(args); return {}; },
    queue: async () => ({messages: []}), icons: async () => ({}),
  });
  const tick = () => new Promise(setImmediate);
  await tick();
  assert.deepEqual(calls, []);
  f.api().page('workbench');
  assert.deepEqual(calls, ['memory']);
  f.element('wb-tabs').onclick({target:{closest:() => ({dataset:{wbTab:'sessions'}})}});
  await tick();
  const content = f.element('wb-content');
  const html = content.innerHTML;
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /受保护会话/);
  assert.doesNotMatch(html, /<script>|data-wb-copy="1"/);
  finish({rows: []});
  await tick();
  assert.equal(content.innerHTML, html);
  const open = () => content.onclick({target:{closest:() => ({dataset:{wbOpen:'0'}})}});
  await open();
  assert.deepEqual(opened, [['open-indexed','codex','safe-id']]);
  f.element('wb-status').value = 'waiting';
  f.element('wb-status').onchange();
  assert.doesNotMatch(content.innerHTML, /Alpha/);
  f.element('wb-source').value = 'codex';
  f.element('wb-source').onchange();
  await tick();
  assert.match(content.innerHTML, /ssh:remote/);
  assert.doesNotMatch(content.innerHTML, /data-wb-open/);
  await open();
  assert.equal(opened.length, 1);
  f.element('wb-search').value = 'absent';
  f.element('wb-search').oninput();
  assert.match(content.innerHTML, /没有符合条件的会话/);
  f.api().page('space');
  assert.equal(content.innerHTML, '');
  assert.deepEqual(calls, ['memory', 'local', 'codex']);
});

test('workbench separates memory measures and marks missing usage and historical limits', async () => {
  const row = (id, value) => ({id, processes: 1, workingSetPrivate: value * 2 ** 20, privateBytes: 308 * 2 ** 20});
  const usage = {status:'partial', records:1, reasons:['budget'], totals:{total:123, input:110, output:13},
    daily:[{date:'2026-04-04', records:1, total:123}], limits:[]};
  const f = rendererFixture({
    resources: async () => ({rows:[row('mcp',10),row('claude',200)]}),
    usage: async () => ({start:'2026-03-29', end:'2026-04-04', apps:{claude:usage,
      codex:{...usage, limits:[{windowMinutes:300, usedPercent:125, observedAt:1000, resetsAt:2000}]}}}),
    queue: async () => ({messages: []}), icons: async () => ({}), threads: async () => ({}),
  });
  const content = f.element('wb-content');
  f.api().page('workbench');
  await new Promise(setImmediate);
  assert.match(content.innerHTML, /210 MiB/);
  assert.match(content.innerHTML, /308 MiB/);
  f.element('wb-tabs').onclick({target:{closest:() => ({dataset:{wbTab:'usage'}})}});
  await new Promise(setImmediate);
  assert.match(content.innerHTML, /已达扫描上限/);
  assert.match(content.innerHTML, /缓存写入<\/dt><dd>—/);
  assert.match(content.innerHTML, /非实时/);
  assert.match(content.innerHTML, /125%/);
  assert.doesNotMatch(content.innerHTML, /data-w="125"|NaN|undefined|style=/);
});

test('the console opens on the board and explains a selected message', async () => {
  const rows = [
    {id: 'msg-1', callerId: 'build-on-laptop', kind: 'message', from: local('claude', 'local_aaaa1111-x'), to: remote('codex', 'r-1'), stage: 'relayed', jobStatus: 'relayed', createdAt: new Date().toISOString(), crossNode: true},
    {id: 'msg-2', callerId: 'plan', kind: 'message', from: local('codex', 'cx-1'), to: local('claude', 'local_aaaa1111-x'), stage: 'unknown', jobStatus: 'unknown', reason: 'Delivery not confirmed: fetch failed', createdAt: new Date().toISOString()},
  ];
  const reviews = [];
  const f = rendererFixture({
    reviewMessage: async (...args) => { reviews.push(args); return {ok: true}; }, deleteMessage: async () => ({deleted: 0}),
    queue: async () => ({messages: rows}),
    threads: async () => ({'claude|local_aaaa1111-x': '发布前检查'}),
    previews: async ids => Object.fromEntries(ids.map(id => [id, id === 'msg-2' ? '请看一下计划第二步' : ''])),
    icons: async () => ({}),
    desktops: async () => ({apps: {codex: {phase: 'attached', profileId: 'codex-test', capabilities: ['read'], runningBuild: {pid: 1}}}, profiles: [], workers: []}),
    relay: async () => ({phase: 'connected', self: {nodeId: 'n_self', name: 'desk'}, relayHost: 'relay.example', nodes: [{nodeId: NODE, name: 'laptop', online: true}], online: 1,
      exposure: {revision: 'absent', rules: [], error: null, protectedCount: 0}}),
  });
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.element('sheet').hidden, true, 'no page covers the board on start');
  const board = f.element('hive').innerHTML;
  assert.match(board, /data-cell="\|claude"/);
  assert.match(board, new RegExp('data-machine="' + NODE + '"'), 'the other machine is on the board');
  assert.match(board, new RegExp('data-link="[^"]*' + NODE), 'the cross-machine message has its link');
  assert.match(f.element('lamps').innerHTML, /中继<\/span><b>1 \/ 1 台在线/);
  assert.match(f.element('asks').innerHTML, /请看一下计划第二步/, 'a message that needs a check waits for the owner, shown by its first line');
  assert.match(f.element('asks').innerHTML, /data-quick-review="msg-2" data-outcome="confirmed_delivered"/);
  assert.match(f.element('asks').innerHTML, /目标应用没有确认收到这条消息：fetch failed/, 'and why its result is unknown');
  assert.match(f.element('doing').innerHTML, /发布前检查/, 'sessions are named by their titles');
  assert.match(f.element('feed').innerHTML, /data-id="msg-1"[\s\S]*data-id="msg-2"|data-id="msg-2"[\s\S]*data-id="msg-1"/);
  assert.match(f.element('inspector').innerHTML, /今天的往来/);

  f.api().select({type: 'message', id: 'msg-1'});
  const inspector = f.element('inspector').innerHTML;
  assert.match(inspector, /build-on-laptop/);
  assert.match(inspector, /已交给中继/);
  assert.match(inspector, /正在等这一步/, 'the next stage is named as the one being waited for');
  assert.match(inspector, /发布前检查/, 'the sending session shows its name');
  assert.match(f.element('hive').innerHTML, /class="link remote live sel"|class="cell[^"]* dim"/, 'the selection lights its place and dims the rest');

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

  f.api().select({type: 'cell', key: '|claude'});
  assert.match(f.element('inspector').innerHTML, /data-session="\|claude\|local_aaaa1111-x"[\s\S]*发布前检查/, 'an app lists its sessions by name');
  assert.match(f.element('feed-scope').textContent, /只看/);

  f.api().page('messages');
  assert.equal(f.element('sheet').hidden, false, 'management pages are sheets over the board');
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

test('another machine shows every app it reported, even with no traffic yet', () => {
  const nodes = [{ nodeId: 'n_remote', name: 'lab', online: true, apps: { claude: { ok: true }, codex: { ok: true }, antigravity: { ok: false }, rogue: { ok: true } } }];
  const model = Hive.build({ rows: [], apps: APPS, nodes, self: { nodeId: 'n_self', name: 'desk' }, since: '2026-12-19T00:00:00Z', titles: {} });
  const remote = model.machines.find(machine => machine.id === 'n_remote');
  assert.deepEqual(remote.cells.map(key => key.split('|')[1]).sort(), ['antigravity', 'claude', 'codex']);
});

test('an app that is not open has no cell, here or on another machine, and old messages do not bring it back', () => {
  const nodes = [{ nodeId: NODE, name: 'laptop', online: true, apps: { claude: { ok: true, running: true }, codex: { ok: true, running: false }, deepseek: { ok: true } } }];
  const rows = [row('m1', local('codex', 'c'), remote('claude', 'r'), 'acknowledged'), row('m2', local('claude', 'a'), remote('codex', 'r'), 'acknowledged'), row('m3', local('claude', 'a'), local('codex', 'c'), 'unknown')];
  const apps = [{ id: 'codex', running: false }, { id: 'claude', running: true }, { id: 'deepseek', running: null }];
  const build = input => Hive.build({ rows, apps, nodes, self: { nodeId: 'n_self', name: 'desk' }, since: '2026-12-19T00:00:00Z', titles: {}, ...input });
  const model = build();
  assert.deepEqual(model.machines.map(m => m.cells.map(key => key.split('|')[1])), [['claude', 'deepseek'], ['claude', 'deepseek']], 'an app whose state is not known stays');
  assert.deepEqual(model.closed.map(c => c.key).sort(), [NODE + '|codex', '|codex'].sort());
  assert.equal(model.links.length + model.seams.length + model.arcs.length, 0, 'no line ends at a closed app');
  assert.ok(model.sessions.some(s => s.key === '|codex|c'), 'its chats are still listed');
  assert.ok(Object.values(model.bounds).every(Number.isFinite));
  const draw = (m, sel, k = 1) => View.render(m, { cam: { x: 0, y: 0, k }, w: 900, h: 500, sel, icons: {}, apps: {}, motion: false, title: () => '' }).markup;
  assert.doesNotMatch(draw(model), /codex/);
  assert.doesNotMatch(draw(build({ rows: [] }), { type: 'cell', key: '|codex' }), / dim"/, 'selecting a closed app without traffic dims nothing');
  const none = build({ apps: apps.map(app => ({ ...app, running: false })), nodes: [] });
  assert.deepEqual(none.machines[0].cells, ['|'], 'a machine with nothing open keeps its place');
  assert.match(draw(none, null, 0.4), /没有打开的应用/);
});

test('a chat that waits for its person shows its question, unfolds to every option, and sends the chosen answer', async () => {
  const waiting = [
    {app: 'claude', threadId: 'local_bbbb2222-y', title: '发布检查', updatedAt: Date.now(), awaiting: {kind: 'input', question: '要合并到 main 吗？', options: ['合并', '先不合']}},
    {app: 'codex', threadId: '01a27991-718c-7261-905c-07a2b70a4e1e', title: '录制线', updatedAt: Math.floor(Date.now() / 1000), awaiting: {kind: 'approval'}},
  ];
  const asked = [];
  const question = {id: 'q1', header: null, question: '要合并到 main 吗？', multiSelect: false, allowText: true, options: [{label: '合并', description: '用 merge'}, {label: '先不合', description: null}]};
  const f = rendererFixture({
    answers: async () => ({requests: [{requestId: 'r', digest: 'd', kind: 'input', answerable: true, proof: false, questions: [question]}]}),
    queue: async () => ({messages: []}),
    threads: async (what) => { asked.push(what); return what === 'waiting' ? waiting : {}; },
    previews: async () => ({}), icons: async () => ({}),
    desktops: async () => ({apps: {}, profiles: [], workers: []}),
    relay: async () => ({phase: 'off', nodes: [], online: 0, exposure: {revision: 'absent', rules: [], error: null, protectedCount: 0}}),
  });
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(asked.includes('waiting'));
  const asks = f.element('asks').innerHTML;
  assert.match(asks, /在等你回答<\/span><span class="ask-title">发布检查</);
  assert.match(asks, /要合并到 main 吗？/);
  assert.match(asks, /在等你批准<\/span><span class="ask-title">录制线</);
  assert.match(asks, /data-open-app="codex" data-open-thread="01a27991-718c-7261-905c-07a2b70a4e1e"/);
  assert.doesNotMatch(asks, /data-ask-submit|data-ask-decide/, 'a folded card has nothing to press by accident');
  assert.equal((asks.match(/>在等你/g) ?? []).length, 2);
  f.api().toggleAsk('|claude|local_bbbb2222-y');
  for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
  const opened = f.element('asks').innerHTML;
  assert.match(opened, /合并<\/b><small>用 merge/);
  assert.match(opened, /data-ask-submit disabled/, 'nothing is sent before something is chosen');
  assert.doesNotMatch(opened, /style=/);
});

test('Gemini has a cell while it is switched on and open, and its card lists jobs instead of chats', async () => {
  const open = async gemini => {
    const f = rendererFixture({
      queue: async () => ({messages: []}), threads: async () => ({}), previews: async () => ({}), icons: async () => ({gemini: null}),
      desktops: async () => ({apps: {claude: {phase: 'attached', profileId: 'p', capabilities: ['read'], runningBuild: {pid: 1}}}, profiles: [], workers: [], gemini}),
      relay: async () => ({phase: 'not_initialized', self: null, nodes: [], online: 0, exposure: {revision: 'absent', rules: [], error: null, protectedCount: 0}}),
    });
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
    return f;
  };
  const on = {running: true, supported: true, version: '1.29.3', queued: 1, active: 1, jobs: [{kind: 'image', state: 'submitted', code: null, createdAt: Date.now()}, {kind: 'music', state: 'failed', code: 'busy_or_draft', createdAt: Date.now()}]};
  const f = await open(on);
  assert.match(f.element('hive').innerHTML, /class="cell busy" data-cell="\|gemini"[^>]*aria-label="Gemini，本机，2 个任务在处理"/);
  f.api().select({type: 'cell', key: '|gemini'});
  const card = f.element('inspector').innerHTML;
  assert.match(card, /1\.29\.3[\s\S]*最近任务[\s\S]*图片[\s\S]*生成中[\s\S]*音乐[\s\S]*busy_or_draft[\s\S]*失败/);
  assert.doesNotMatch(card, /适配包|MCP 接入/, 'the pages for the chat apps do not apply to it');
  assert.doesNotMatch((await open({...on, running: false})).element('hive').innerHTML, /\|gemini/, 'closed, it has no cell');
  assert.doesNotMatch((await open(null)).element('hive').innerHTML, /\|gemini/, 'switched off, it has no cell');
  const updated = (await open({...on, running: null, supported: false, queued: 0, active: 0})).element('hive').innerHTML;
  assert.match(updated, /data-cell="\|gemini"[^>]*版本不支持/, 'an unsupported version stays and says so');
});
