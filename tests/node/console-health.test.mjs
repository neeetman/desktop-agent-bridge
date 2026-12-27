import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import createHealthReader from '../../src/console/health.cjs';
import {startRouter} from '../../src/mcp/peer-router.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'console-health-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const directory = path.join(root, 'runtime/router');
  await fs.mkdir(directory, {recursive: true});
  return {root, directory};
}

test('health snapshot is authenticated, passive and limited to console fields', async t => {
  const {directory} = await fixture(t);
  let probes = 0;
  const running = await startRouter({directory, port: 0, backendRequest: async () => { probes++; return {}; }});
  try {
    const {router, server} = running;
    const url = 'http://127.0.0.1:' + server.address().port + '/v1/health/snapshot';
    const headers = {Authorization: 'Bearer ' + router.state.token};
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, {headers: {...headers, Origin: 'https://example.org'}})).status, 401);
    assert.deepEqual(await (await fetch(url, {headers})).json(), {health: {}});
    const checkedAt = '2026-01-01T00:00:00Z';
    router.state.health.claude = {
      status: 'degraded', ok: false, checkedAt, lastFailure: {detail: 'private'},
      steps: [{step: 'service_http', ok: false, route: '/private', error: 'private'}],
    };
    router.state.health.extra = {status: 'private'};
    const generation = router.store.generation;
    assert.deepEqual(await (await fetch(url, {headers})).json(), {health: {
      claude: {status: 'degraded', ok: false, checkedAt, steps: [{step: 'service_http', ok: false}]},
    }});
    assert.equal(probes, 0);
    assert.equal(router.store.generation, generation);
  } finally { await running.close(); }
});

test('console skips history online and reloads only changed offline state', async t => {
  const {root, directory} = await fixture(t);
  const file = path.join(directory, 'state.json');
  await fs.writeFile(file, JSON.stringify({health: {codex: {status: 'paused', private: 'omit'}}}));
  let response = {health: {}}, reads = 0;
  const calls = [];
  const latestHealth = createHealthReader({
    root,
    local: async (connection, route) => {
      calls.push([connection, route]);
      if (!response) throw Error('HTTP 404');
      return response;
    },
    read: async name => { reads++; return JSON.parse(await fs.readFile(path.join(root, name), 'utf8')); },
  });
  assert.deepEqual(await latestHealth(), {});
  assert.deepEqual(calls, [['runtime/router/connection.json', '/v1/health/snapshot']]);
  response = {health: {claude: {status: 'healthy', private: 'omit'}}};
  assert.deepEqual(JSON.parse(JSON.stringify(await latestHealth())), {claude: {status: 'healthy', steps: []}});
  assert.equal(reads, 0);
  response = null;
  for (let i = 0; i < 3; i++)
    assert.deepEqual(JSON.parse(JSON.stringify(await latestHealth())), {codex: {status: 'paused', steps: []}});
  assert.equal(reads, 1);
  await fs.writeFile(file + '.next', JSON.stringify({health: {codex: {status: 'healthy'}}}));
  await fs.rename(file + '.next', file);
  assert.equal((await latestHealth()).codex.status, 'healthy');
  assert.equal(reads, 2);
  await fs.writeFile(file, '{');
  assert.deepEqual(await latestHealth(), {});
  await fs.unlink(file);
  assert.deepEqual(await latestHealth(), {});
  response = {health: {claude: {status: 'paused'}}};
  assert.equal((await latestHealth()).claude.status, 'paused');
});

test('offline health reads only the delta envelope and follows replacement by a full snapshot', async t => {
  const {root, directory} = await fixture(t);
  const file = path.join(directory, 'state.json');
  const reads = [];
  const latestHealth = createHealthReader({
    root, local:async () => { throw Error('offline'); },
    read:async name => {
      reads.push(name);
      return JSON.parse(await fs.readFile(path.join(root, name), 'utf8'));
    },
  });
  const envelope = {
    routerDelta:1, base:'a'.repeat(32), sha256:'b'.repeat(64),
    state:{messages:null,jobs:null,keys:null,health:{codex:{status:'paused',extra:'hidden'}}},
    changes:{messages:{},jobs:{},keys:{}},
  };
  await fs.writeFile(file, JSON.stringify(envelope));
  const result = await latestHealth();
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {codex:{status:'paused',steps:[]}});
  assert.equal((await latestHealth()).codex.status,'paused');
  assert.deepEqual(reads,['runtime/router/state.json']);
  await fs.writeFile(file + '.next', JSON.stringify({...envelope,routerDelta:2,health:{codex:{status:'ignored'}}}));
  await fs.rename(file + '.next', file);
  assert.deepEqual(await latestHealth(),{});
  await fs.writeFile(file, JSON.stringify({health:{claude:{status:'healthy'}}}));
  assert.equal((await latestHealth()).claude.status,'healthy');
  assert.deepEqual(reads,Array(3).fill('runtime/router/state.json'));
});
