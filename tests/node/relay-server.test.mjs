import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRelay, authPayload } from '../../src/relay/relay-server.mjs';
import { sealEnvelope, openEnvelope } from '../../src/relay/envelope.mjs';
import { sign } from '../../src/relay/keys.mjs';
import { b64u } from '../../src/relay/encoding.mjs';
import { meshIdOf } from '../../src/relay/roster.mjs';
import { makeController, makeNode, genesisRoster, nextRoster, signRoster, connect, ORIGIN } from './relay-fixtures.mjs';

const TOKEN = 'test-mesh-token';

async function login(relay, meshId, keys) {
  const client = connect(relay.url);
  const challenge = await client.next('challenge');
  const ts = Date.now();
  const sig = b64u(await sign(keys, authPayload({ relayOrigin: challenge.relayOrigin, nonce: challenge.nonce, meshId, id: keys.id, ts })));
  client.send({ t: 'auth', meshId, id: keys.id, ts, sig });
  client.ready = await client.next(frame => frame.t === 'ready' || frame.t === 'error');
  return client;
}

async function mesh({ dbPath } = {}) {
  const phone = await makeController('phone'), desk = await makeNode('desk'), laptop = await makeNode('laptop');
  const genesis = genesisRoster({ nodes: [desk, laptop], controllers: [phone] });
  const signed = await signRoster(genesis, phone);
  const relay = await startRelay({ dbPath, relayOrigin: ORIGIN, meshCreationToken: TOKEN });
  const setup = connect(relay.url); await setup.next('challenge');
  setup.send({ t: 'genesis', token: TOKEN, signed });
  const { meshId } = await setup.next('mesh'); setup.close();
  assert.equal(meshId, await meshIdOf(genesis));
  return { relay, meshId, phone, desk, laptop, genesis, signed };
}
const message = (from, to, text) => ({ kind: 'message', id: `m-${text}`, from: { node: from.keys.id, app: 'claude', threadId: 'a' }, to: { node: to.keys.id, app: 'codex', threadId: 'b' }, body: { text } });

test('mesh creation needs the operator token and a self-consistent genesis', async () => {
  const phone = await makeController('phone');
  const signed = await signRoster(genesisRoster({ controllers: [phone] }), phone);
  const relay = await startRelay({ relayOrigin: ORIGIN, meshCreationToken: TOKEN });
  try {
    const client = connect(relay.url); await client.next('challenge');
    client.send({ t: 'genesis', token: 'wrong', signed });
    assert.equal((await client.next('error')).code, 'MESH_CREATION_DENIED');
    client.send({ t: 'genesis', token: TOKEN, signed: { ...signed, roster: { ...signed.roster, issuedAt: '2026-12-17T00:00:00Z' } } });
    assert.equal((await client.next('error')).code, 'CHALLENGE_MISMATCH');
    client.send({ t: 'put', env: {} });
    assert.equal((await client.next('error')).code, 'AUTH_REQUIRED');
    client.close();
  } finally { await relay.close(); }
});

test('members authenticate, exchange envelopes online and offline, and take them once', async () => {
  const { relay, meshId, desk, laptop, phone } = await mesh();
  try {
    const stranger = await makeNode('stranger');
    assert.equal((await login(relay, meshId, stranger.keys)).ready.code, 'NOT_A_MEMBER');

    const a = await login(relay, meshId, desk.keys);
    assert.equal(a.ready.t, 'ready'); assert.deepEqual(a.ready.online, []);
    // Laptop is offline: the envelope waits in its mailbox.
    const offline = await sealEnvelope({ meshId, sender: desk.keys, recipient: laptop.entry, inner: message(desk, laptop, 'offline') });
    a.send({ t: 'put', env: offline });
    assert.equal((await a.next('stored')).eid, offline.eid);
    a.send({ t: 'put', env: offline }); // retry after an unknown outcome is idempotent
    assert.equal((await a.next('stored')).eid, offline.eid);

    const b = await login(relay, meshId, laptop.keys);
    assert.equal(b.ready.pending, 1);
    assert.equal((await a.next('presence')).id, laptop.keys.id);
    const delivered = await b.next('deliver');
    assert.equal((await openEnvelope(delivered.env, { recipient: laptop.keys, senderEntry: desk.entry })).body.text, 'offline');
    b.send({ t: 'take', eid: delivered.env.eid });
    assert.equal((await b.next('taken')).removed, true);

    const live = await sealEnvelope({ meshId, sender: laptop.keys, recipient: desk.entry, inner: message(laptop, desk, 'live') });
    b.send({ t: 'put', env: live });
    await b.next('stored');
    assert.equal((await a.next('deliver')).env.eid, live.eid);

    // Reconnecting does not redeliver what was taken; untaken envelopes come back.
    b.close(); await b.closed;
    const again = await login(relay, meshId, laptop.keys);
    assert.equal(again.ready.pending, 0);

    // The relay refuses envelopes whose sender is not the authenticated member.
    const spoofed = await sealEnvelope({ meshId, sender: laptop.keys, recipient: desk.entry, inner: message(laptop, desk, 'spoof') });
    a.send({ t: 'put', env: spoofed });
    assert.equal((await a.next('rejected')).code, 'WRONG_SENDER');
    const resigned = { ...live, eid: spoofed.eid };
    again.send({ t: 'put', env: resigned });
    assert.equal((await again.next('rejected')).code, 'BAD_SIGNATURE');
    // A controller can address a node as well.
    const p = await login(relay, meshId, phone.device);
    const query = await sealEnvelope({ meshId, sender: phone.device, recipient: desk.entry, inner: { kind: 'query', id: 'q1', from: { controller: phone.device.id } } });
    p.send({ t: 'put', env: query }); await p.next('stored');
    assert.equal((await a.next('deliver')).env.from, phone.device.id);
    for (const client of [a, again, p]) client.close();
  } finally { await relay.close(); }
});

test('mailbox quotas are enforced', async () => {
  const phone = await makeController('phone'), desk = await makeNode('desk'), laptop = await makeNode('laptop');
  const signed = await signRoster(genesisRoster({ nodes: [desk, laptop], controllers: [phone] }), phone);
  const relay = await startRelay({ relayOrigin: ORIGIN, meshCreationToken: TOKEN, limits: { mailboxCount: 1 } });
  try {
    const setup = connect(relay.url); await setup.next('challenge');
    setup.send({ t: 'genesis', token: TOKEN, signed }); const { meshId } = await setup.next('mesh'); setup.close();
    const a = await login(relay, meshId, desk.keys);
    const first = await sealEnvelope({ meshId, sender: desk.keys, recipient: laptop.entry, inner: message(desk, laptop, '1') });
    a.send({ t: 'put', env: first }); await a.next('stored');
    a.send({ t: 'put', env: await sealEnvelope({ meshId, sender: desk.keys, recipient: laptop.entry, inner: message(desk, laptop, '2') }) });
    assert.equal((await a.next('rejected')).code, 'MAILBOX_FULL');
    a.close();
  } finally { await relay.close(); }
});

test('roster updates are verified, broadcast, and revoke members and their mailboxes', async () => {
  const { relay, meshId, desk, laptop, phone, genesis } = await mesh();
  try {
    const a = await login(relay, meshId, desk.keys), b = await login(relay, meshId, laptop.keys);
    await a.next('presence');
    const pending = await sealEnvelope({ meshId, sender: desk.keys, recipient: laptop.entry, inner: message(desk, laptop, 'x') });
    a.send({ t: 'put', env: pending }); await a.next('stored'); await b.next('deliver');

    // A node cannot sign a roster update.
    const v2 = await nextRoster(genesis, meshId, r => {
      r.nodes = r.nodes.filter(n => n.nodeId !== laptop.keys.id);
      r.revoked.push({ id: laptop.keys.id, at: '2026-12-16T03:00:00Z', reason: 'retired' });
    });
    a.send({ t: 'roster', chain: [{ roster: v2, sig: { controllerId: desk.keys.id, webauthn: {} } }] });
    assert.equal((await a.next('error')).code, 'UNAUTHORIZED_SIGNER');

    const p = await login(relay, meshId, phone.device);
    p.send({ t: 'roster', chain: [await signRoster(v2, phone)] });
    assert.equal((await p.next('roster.ok')).version, 2);
    assert.equal((await a.next('roster')).chain[0].roster.version, 2);
    assert.equal((await b.closed).code, 4003);
    assert.equal((await login(relay, meshId, laptop.keys)).ready.code, 'NOT_A_MEMBER');
    a.send({ t: 'put', env: await sealEnvelope({ meshId, sender: desk.keys, recipient: laptop.entry, inner: message(desk, laptop, 'late') }) });
    assert.equal((await a.next('rejected')).code, 'UNKNOWN_RECIPIENT');

    a.send({ t: 'roster.get', fromVersion: 0 });
    assert.deepEqual((await a.next('roster')).chain.map(s => s.roster.version), [1, 2]);
    a.close(); p.close();
  } finally { await relay.close(); }
});

test('the relay restores meshes and mailboxes from its database after a restart', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-db-'));
  const dbPath = path.join(directory, 'relay.sqlite');
  try {
    const { relay, meshId, desk, laptop } = await mesh({ dbPath });
    const a = await login(relay, meshId, desk.keys);
    const env = await sealEnvelope({ meshId, sender: desk.keys, recipient: laptop.entry, inner: message(desk, laptop, 'kept') });
    a.send({ t: 'put', env }); await a.next('stored'); a.close();
    await relay.close();

    const restarted = await startRelay({ dbPath, relayOrigin: ORIGIN });
    try {
      const b = await login(restarted, meshId, laptop.keys);
      assert.equal(b.ready.pending, 1);
      assert.equal((await b.next('deliver')).env.eid, env.eid);
      b.close();
    } finally { await restarted.close(); }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
