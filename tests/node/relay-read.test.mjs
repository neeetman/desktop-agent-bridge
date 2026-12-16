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
  assert.deepEqual(small, { turns: [{ id: 'a', text: 'short' }], returnedTurns: 1, availableTurns: 1, truncatedStrings: 0, truncated: false });
  assert.equal(boundedTurns(undefined).returnedTurns, 0);
});

test('exposure accepts read and still rejects unknown actions', () => {
  validateExposure({ version: 1, rules: [{ peers: ['*'], app: 'codex', threads: ['t'], allow: ['read'] }] });
  assert.throws(() => validateExposure({ version: 1, rules: [{ peers: ['*'], app: 'codex', threads: ['t'], allow: ['write'] }] }), /allow/);
});
