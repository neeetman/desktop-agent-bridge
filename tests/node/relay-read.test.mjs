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
