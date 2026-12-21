import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedTurns, READ_LIMITS } from '../../src/mcp/remote-peers.mjs';
import { validateExposure } from '../../src/relay/exposure.mjs';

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
});

test('requests survive ordinary clock drift; a really expired one gets an EXPIRED answer and the clock offset shows', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { RemotePeers } = await import('../../src/mcp/remote-peers.mjs');
  const { makeRequest, checkRequest, RPC_LIMITS } = await import('../../src/relay/rpc.mjs');
  const A = 'n_' + 'a'.repeat(26), B = 'n_' + 'b'.repeat(26);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-clock-'));
  try {
    fs.writeFileSync(path.join(directory, 'exposure.json'), JSON.stringify({ version: 1, rules: [] }));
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
    const offset = asker.nodes().nodes.find(node => node.nodeId === B).clockOffsetMs;
    assert.ok(offset > 29000 && offset <= 30000, String(offset));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
