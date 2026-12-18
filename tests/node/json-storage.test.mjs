import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { replaceFile, writeJson, readJson, STARTUP_REPLACE } from '../../src/lib/json-storage.mjs';
import { PeerRouter } from '../../src/mcp/peer-router.mjs';

const refusal = code => Object.assign(new Error(code), { code });

test('a transient Windows replace refusal is retried with backoff, then succeeds', () => {
  const waits = [];
  let calls = 0;
  const attempts = replaceFile('a.tmp', 'a', { sleep: ms => waits.push(ms), rename: () => { if (++calls < 3) throw refusal('EPERM'); } });
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [25, 50]);
});

test('a persistent refusal gives up after the attempt budget; other errors are not retried', () => {
  let calls = 0;
  assert.throws(() => replaceFile('a.tmp', 'a', { attempts: 4, sleep: () => {}, rename: () => { calls++; throw refusal('EBUSY'); } }), { code: 'EBUSY' });
  assert.equal(calls, 4);
  calls = 0;
  assert.throws(() => replaceFile('a.tmp', 'a', { sleep: () => {}, rename: () => { calls++; throw refusal('ENOENT'); } }), { code: 'ENOENT' });
  assert.equal(calls, 1);
});

test('a failed write leaves neither a temporary file nor a changed target', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'json-storage-'));
  try {
    const file = path.join(directory, 'state.json');
    writeJson(file, { version: 1 });
    assert.throws(() => writeJson(file, { version: 2 }, { attempts: 2, sleep: () => {}, rename: () => { throw refusal('EPERM'); } }), { code: 'EPERM' });
    assert.deepEqual(readJson(file), { version: 1 });
    assert.deepEqual(fs.readdirSync(directory), ['state.json']);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a router whose state cannot be saved keeps running and retries later', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'router-save-'));
  const router = new PeerRouter({ directory, backendRequest: async () => ({}), pollMs: 1e9, storeOptions: { retryMs: 10, replace: { sleep: async () => {} } } });
  const original = fs.renameSync;
  try {
    await router.save();
    fs.renameSync = () => { throw refusal('EPERM'); };
    router.state.marker = 1;
    assert.equal(await router.save(), false);
    assert.equal(router.saveFailure.code, 'EPERM');
    fs.renameSync = original;
    router.state.marker = 2;
    assert.equal(await router.save(), true);
    assert.equal(router.saveFailure, null);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'state.json'), 'utf8')).marker, 2);
    assert.deepEqual(fs.readdirSync(directory).filter(name => name.endsWith('.tmp')), []);
  } finally { fs.renameSync = original; router.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('startup writes outlast refusals that exceed the normal retry budget', () => {
  let calls = 0;
  const rename = () => { if (++calls <= 20) throw refusal('EPERM'); };
  assert.throws(() => replaceFile('a.tmp', 'a', { sleep: () => {}, rename }), { code: 'EPERM' });
  calls = 0;
  assert.equal(replaceFile('a.tmp', 'a', { ...STARTUP_REPLACE, sleep: () => {}, rename }), 21);
});
