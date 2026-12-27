import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedTurns, READ_LIMITS } from '../../src/mcp/remote-peers.mjs';
import { exposed, mayShare, validateExposure } from '../../src/relay/exposure.mjs';

test('read results shorten long strings and drop older turns to fit one envelope', () => {
  const turns = Array.from({ length: 30 }, (_, i) => ({ id: i, items: [{ text: 'y'.repeat(7000) }] }));
  const result = boundedTurns(turns, { turnLimit: 50 });
  assert.equal(result.availableTurns, 30);
  assert.ok(result.returnedTurns <= READ_LIMITS.maxTurns);
  assert.ok(Buffer.byteLength(JSON.stringify(result.turns)) <= READ_LIMITS.maxBytes);
  assert.equal(result.turns[0].id, 0, 'newest turns are kept first');
  assert.ok(result.truncated);
  const small = boundedTurns([{ id: 'a', text: 'short' }], {});
  assert.deepEqual(small, { turns: [{ id: 'a', text: 'short' }], returnedTurns: 1, availableTurns: 1, truncatedStrings: 0, droppedItems: 0, truncated: false });
  // One huge turn keeps its newest items instead of disappearing.
  const huge = boundedTurns([{ id: 'big', items: Array.from({ length: 40 }, (_, i) => ({ n: i, text: 'z'.repeat(7000) })) }]);
  assert.equal(huge.returnedTurns, 1);
  assert.equal(huge.turns[0].items.at(-1).n, 39);
  assert.ok(huge.droppedItems > 0 && huge.turns[0].droppedEarlierItems === huge.droppedItems && huge.truncated);
  assert.ok(Buffer.byteLength(JSON.stringify(huge.turns)) <= READ_LIMITS.maxBytes);
  assert.equal(boundedTurns(undefined).returnedTurns, 0);
});

test('remote history limits count escaped UTF-8, delimiters and the shortened strings of dropped turns', () => {
  const first = {id:'1',items:[{text:'a"\\'}, {text:'我🌍\n'}, null]};
  const second = {id:'2',items:[]};
  const extra = {id:'3',items:[{text:'x'.repeat(100)}]};
  const exact = Buffer.byteLength(JSON.stringify([first,second]));
  const run = maxBytes => boundedTurns([first,second,extra],{limits:{...READ_LIMITS,maxStringChars:10,maxBytes}});
  assert.deepEqual(run(exact).turns,[first,second]);
  assert.deepEqual(run(exact-1).turns,[first]);
  assert.equal(run(exact-1).truncatedStrings,1);
  assert.equal(run(exact-1).truncated,true);
});

test('bounding a very long chat stays fast (it runs on the router main thread)', () => {
  const turns = Array.from({ length: 10 }, (_, i) => ({ id: 't' + i, items: Array.from({ length: 400 }, (_, j) => ({ text: '字'.repeat(3000) + j })) }));
  const started = performance.now();
  const result = boundedTurns(turns, { turnLimit: 20 });
  assert.ok(performance.now() - started < 500, `took ${performance.now() - started} ms`);
  assert.equal(result.returnedTurns, 1);
  assert.equal(result.turns[0].items.at(-1).text.endsWith('399'), true);
  assert.ok(Buffer.byteLength(JSON.stringify(result.turns)) <= READ_LIMITS.maxBytes);
});

test('exposure accepts read and still rejects unknown actions', () => {
  validateExposure({ version: 1, rules: [{ peers: ['*'], app: 'codex', threads: ['t'], allow: ['read'] }] });
  assert.throws(() => validateExposure({ version: 1, rules: [{ peers: ['*'], app: 'codex', threads: ['t'], allow: ['write'] }] }), /allow/);
  assert.throws(() => validateExposure({ version: 1, restrictNodes: 'yes', rules: [] }), /restrictNodes/);
});

test('machines share every chat unless restricted; controllers and protected chats never fall under that default', () => {
  const node = { nodeId: 'n_' + 'a'.repeat(26), name: 'a' }, controller = { nodeId: 'c_' + 'a'.repeat(26), name: 'a' };
  const ask = (config, peer, id = 't', protectedIds = []) => exposed(validateExposure(config), { peer, app: 'deepseek', thread: { id }, action: 'message', protectedIds });
  const listed = { version: 1, rules: [{ peers: ['a'], app: 'deepseek', threads: ['listed'], allow: ['message'] }] };
  for (const config of [null, { version: 1, rules: [] }, listed]) {
    assert.equal(ask(config, node), true);
    assert.equal(ask(config, controller), false);
    assert.equal(ask(config, node, 't', ['t']), false);
  }
  assert.equal(ask(listed, controller, 'listed'), true);
  const restricted = { ...listed, restrictNodes: true };
  assert.equal(ask(restricted, node), false); assert.equal(ask(restricted, node, 'listed'), true);
  assert.equal(ask(null, undefined), false);
  assert.equal(mayShare(validateExposure(null), { peer: node, app: 'codex', action: 'list' }), true);
  assert.equal(mayShare(validateExposure(null), { peer: controller, app: 'codex', action: 'list' }), false);
  assert.equal(mayShare(restricted, { peer: node, app: 'codex', action: 'message' }), false);
});

test('a remote command that does not mention restrictNodes keeps the restriction', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { RemotePeers } = await import('../../src/mcp/remote-peers.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-restrict-')), file = path.join(directory, 'exposure.json');
  try {
    const peers = new RemotePeers({ directory, state: {}, save() {}, commitQueue() {} }, { relayDirectory: directory });
    const update = exposure => peers.runAction({ action: 'exposure.update', params: { exposure } });
    const stored = () => JSON.parse(fs.readFileSync(file, 'utf8')).restrictNodes;
    await update({ version: 1, rules: [] }); assert.equal(stored(), undefined);
    await update({ version: 1, restrictNodes: true, rules: [] }); assert.equal(stored(), true);
    await update({ version: 1, rules: [] }); assert.equal(stored(), true);
    await update({ version: 1, restrictNodes: false, rules: [] }); assert.equal(stored(), false);
    fs.writeFileSync(file, '{broken'); await update({ version: 1, rules: [] }); assert.equal(stored(), true);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a machine says which of its apps are open, and the other machines keep that', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { RemotePeers } = await import('../../src/mcp/remote-peers.mjs');
  const { openApps, readSupervisor } = await import('../../src/mcp/open-apps.mjs');
  const now = Date.now(), supervisor = (lastTickAt) => () => ({ lastTickAt, apps: { codex: { pid: null }, claude: { pid: 7 } } });
  assert.deepEqual(await openApps({ now, supervisor: supervisor(now - 2000), hub: async () => ({ hub: null }) }), { codex: false, claude: true, antigravity: false });
  assert.deepEqual(await openApps({ now, supervisor: supervisor(now - 600000), hub: async () => { throw Error('x'); } }), {}, 'a stopped supervisor says nothing');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-open-')), B = 'n_' + 'b'.repeat(26);
  try {
    assert.doesNotThrow(() => readSupervisor(), 'the real location can be read, or is absent');
    fs.mkdirSync(path.join(directory, 'runtime/supervisor'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'runtime/supervisor/state.json'), JSON.stringify(supervisor(now)()));
    assert.deepEqual(await openApps({ now, supervisor: () => readSupervisor(directory), hub: async () => ({ hub: null }) }), { codex: false, claude: true, antigravity: false });
    const router = { directory, state: { health: { codex: { ok: true }, claude: { ok: true }, deepseek: { ok: true } }, messages: {}, decisions: {}, jobs: {} }, save() {}, commitQueue() {} };
    const peers = new RemotePeers(router, { relayDirectory: directory });
    const summary = peers.stateSummary({ level: 'peer', open: { codex: false, claude: true } });
    assert.deepEqual(Object.values(summary.health.apps).map(row => row.running), [false, true, undefined]);
    peers.ask = async () => ({ body: summary });
    peers.state.status = { self: { nodeId: 'n_' + 'a'.repeat(26) }, nodes: [{ nodeId: B, name: 'b', online: true, features: ['rpc'] }] };
    peers.refreshPeerApps(now); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(peers.nodes().nodes[0].apps, { codex: { ok: true, running: false }, claude: { ok: true, running: true }, deepseek: { ok: true } });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('requests survive ordinary clock drift; a really expired one gets an EXPIRED answer and the clock offset shows', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { RemotePeers } = await import('../../src/mcp/remote-peers.mjs');
  const { makeRequest, checkRequest, RPC_LIMITS } = await import('../../src/relay/rpc.mjs');
  const A = 'n_' + 'a'.repeat(26), B = 'n_' + 'b'.repeat(26);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-clock-'));
  try {
    fs.writeFileSync(path.join(directory, 'exposure.json'), JSON.stringify({ version: 1, restrictNodes: true, rules: [] }));
    const status = self => ({ self: { nodeId: self, name: self === A ? 'a' : 'b' }, connected: true, nodes: [{ nodeId: A, name: 'a' }, { nodeId: B, name: 'b', features: ['rpc'] }] });
    const router = { directory, state: {}, save() {}, commitQueue() {}, backendRequest: async () => ({ threads: [] }) };
    const peers = new RemotePeers(router, { relayDirectory: directory });
    peers.setStatus(status(B));
    // 30 s past the deadline on the receiver's clock is within the tolerance: answered normally.
    const now = Date.now();
    const late = makeRequest({ from: { node: A }, to: { node: B }, method: 'threads.list', params: {}, deadline: now - 30000, sentAt: now - 60000 });
    assert.equal(checkRequest(late).expired, false);
    await peers.inbound({ from: A, fromName: 'a', eid: 'e1', inner: late });
    let [reply] = Object.values(peers.state.items).map(item => item.inner);
    assert.equal(reply.outcome, 'ok'); assert.deepEqual(reply.result, { results: [] }); assert.ok(Number.isSafeInteger(reply.at));
    // Past the tolerance: never run, answered with EXPIRED and the two clocks.
    peers.state.items = {};
    const gone = makeRequest({ from: { node: A }, to: { node: B }, method: 'threads.list', params: {}, deadline: now - RPC_LIMITS.clockSkewMs - 5000, sentAt: now - 120000 });
    await peers.inbound({ from: A, fromName: 'a', eid: 'e2', inner: gone });
    [reply] = Object.values(peers.state.items).map(item => item.inner);
    assert.equal(reply.outcome, 'error'); assert.equal(reply.error.code, 'EXPIRED'); assert.match(reply.error.message, /reads 120s after the sender.s send time/);
    assert.equal(peers.state.responses[gone.id], undefined);
    // The sender sees the code and message, and the responder's clock offset in its node list.
    const asker = new RemotePeers({ directory, state: {}, save() {}, commitQueue() {} }, { relayDirectory: directory, queryTimeoutMs: 2000 });
    asker.setStatus(status(A));
    const pending = asker.queryThreads({ node: 'b' });
    const request = Object.values(asker.state.items)[0].inner;
    await asker.inbound({ from: B, fromName: 'b', eid: 'e3', inner: { kind: 'response', id: 'r1', from: { node: B }, ref: request.id, outcome: 'error', at: Date.now() + 30000, error: { code: 'EXPIRED', message: 'request expired on arrival' } } });
    assert.deepEqual(await pending, { node: B, code: 'EXPIRED', error: 'request expired on arrival' });
    const node = asker.nodes().nodes.find(entry => entry.nodeId === B);
    assert.ok(Math.abs(node.clockOffsetMs - 30000) < 1000, String(node.clockOffsetMs));
    assert.ok(node.clockRttMs >= 0 && node.clockRttMs < 1000, String(node.clockRttMs));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('clock offsets come from the round-trip midpoint; slow and looser samples are dropped', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { RemotePeers } = await import('../../src/mcp/remote-peers.mjs');
  const A = 'n_' + 'a'.repeat(26), B = 'n_' + 'b'.repeat(26);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-ntp-'));
  try {
    fs.writeFileSync(path.join(directory, 'exposure.json'), JSON.stringify({ version: 1, rules: [] }));
    const asker = new RemotePeers({ directory, state: {}, save() {}, commitQueue() {} }, { relayDirectory: directory, queryTimeoutMs: 2000 });
    asker.setStatus({ self: { nodeId: A, name: 'a' }, connected: true, nodes: [{ nodeId: A, name: 'a' }, { nodeId: B, name: 'b', features: ['rpc'] }] });
    let eid = 0;
    // Ask once; pretend the request left `ago` ms before now and B stamped its answer at now + `ahead`.
    const sample = async (ago, ahead) => {
      const pending = asker.queryThreads({ node: 'b' });
      const request = Object.values(asker.state.items).at(-1).inner;
      assert.equal(asker.sentAt.has(request.id), true);
      assert.equal(request.sentAt, asker.sentAt.get(request.id));
      asker.sentAt.set(request.id, Date.now() - ago);
      await asker.inbound({ from: B, fromName: 'b', eid: `e${++eid}`, inner: { kind: 'response', id: `r${eid}`, from: { node: B }, ref: request.id, outcome: 'ok', at: Date.now() + ahead, result: { results: [] } } });
      await pending;
      assert.equal(asker.sentAt.has(request.id), false);
      return asker.nodes().nodes.find(node => node.nodeId === B);
    };
    // Sent 2 s ago and stamped just now: B's stamp lies 1 s after the midpoint, so B reads about 1 s ahead.
    let node = await sample(2000, 0);
    assert.ok(Math.abs(node.clockOffsetMs - 1000) < 200, String(node.clockOffsetMs));
    assert.ok(node.clockRttMs >= 2000 && node.clockRttMs < 2200, String(node.clockRttMs));
    // A round trip over 5 s (it sat in a queue somewhere) is not a sample.
    node = await sample(9000, 15000);
    assert.ok(Math.abs(node.clockOffsetMs - 1000) < 200, String(node.clockOffsetMs));
    // A looser recent sample does not replace a tighter one; a tighter one does.
    node = await sample(4000, 5000);
    assert.ok(Math.abs(node.clockOffsetMs - 1000) < 200, String(node.clockOffsetMs));
    node = await sample(200, -3000);
    assert.ok(Math.abs(node.clockOffsetMs + 2900) < 200, String(node.clockOffsetMs));
    assert.ok(node.clockRttMs < 400, String(node.clockRttMs));
    // A looser sample replaces a tighter one once that is over 10 minutes old.
    asker.state.clock[B].at = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    node = await sample(3000, 0);
    assert.ok(Math.abs(node.clockOffsetMs - 1500) < 200, String(node.clockOffsetMs));
    // A response nobody is waiting for (a late copy, or from before a restart) is not a sample.
    asker.state.clock = {};
    await asker.inbound({ from: B, fromName: 'b', eid: 'late', inner: { kind: 'response', id: 'late', from: { node: B }, ref: 'gone', outcome: 'ok', at: Date.now(), result: {} } });
    assert.equal(asker.nodes().nodes.find(entry => entry.nodeId === B).clockOffsetMs, undefined);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
