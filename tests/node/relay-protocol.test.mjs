import test from 'node:test';
import assert from 'node:assert/strict';
import { canonical, b64u, fromB64u, randomBytes, ProtocolError } from '../../src/relay/encoding.mjs';
import { sealEnvelope, openEnvelope } from '../../src/relay/envelope.mjs';
import { verifyAssertion, derToRaw } from '../../src/relay/webauthn.mjs';
import { verifyGenesis, verifyUpdate, verifyChain, meshIdOf, enrollmentMac, checkEnrollment } from '../../src/relay/roster.mjs';
import { verifyCommand } from '../../src/relay/commands.mjs';
import { makeController, makeNode, genesisRoster, nextRoster, signRoster, signCommand, createAuthenticator } from './relay-fixtures.mjs';

const rejects = (promise, code) => assert.rejects(promise, error => error instanceof ProtocolError && error.code === code);

test('canonical JSON sorts keys, drops undefined and refuses non-integers', () => {
  assert.equal(canonical({ b: 1, a: [true, null, 'x'], c: undefined }), '{"a":[true,null,"x"],"b":1}');
  assert.throws(() => canonical({ n: 1.5 }), /safe integers/);
  const bytes = randomBytes(33);
  assert.deepEqual(fromB64u(b64u(bytes)), bytes);
  assert.throws(() => fromB64u('ab+/'), /base64url/);
});

test('envelopes round-trip and reject tampering, wrong recipients and spoofed inner senders', async () => {
  const a = await makeNode('desk'), b = await makeNode('laptop'), c = await makeNode('spare');
  const inner = { kind: 'message', id: 'm1', from: { node: a.keys.id, app: 'claude', threadId: 'secret-thread-one' }, to: { node: b.keys.id, app: 'codex', threadId: 'secret-thread-two' }, body: { text: '你好' } };
  const env = await sealEnvelope({ meshId: 'mesh', sender: a.keys, recipient: b.entry, inner });
  assert.equal(env.from, a.keys.id); assert.equal(env.to, b.keys.id);
  assert.ok(!JSON.stringify(env).includes('你好') && !JSON.stringify(env).includes('secret-thread'));
  assert.deepEqual(await openEnvelope(env, { recipient: b.keys, senderEntry: a.entry }), inner);

  const flipped = { ...env, ct: b64u(fromB64u(env.ct).map((byte, i) => i === 0 ? byte ^ 1 : byte)) };
  await rejects(openEnvelope(flipped, { recipient: b.keys, senderEntry: a.entry }), 'BAD_SIGNATURE');
  await rejects(openEnvelope({ ...env, to: c.keys.id }, { recipient: c.keys, senderEntry: a.entry }), 'BAD_SIGNATURE');
  await rejects(openEnvelope(env, { recipient: c.keys, senderEntry: a.entry }), 'WRONG_RECIPIENT');
  await rejects(openEnvelope(env, { recipient: b.keys, senderEntry: c.entry }), 'WRONG_SENDER');
  await rejects(sealEnvelope({ meshId: 'mesh', sender: a.keys, recipient: b.entry, inner: { ...inner, from: { node: c.keys.id } } }), 'SENDER_MISMATCH');
  const old = await sealEnvelope({ meshId: 'mesh', sender: a.keys, recipient: b.entry, inner, ttlMs: 1000, now: Date.now() - 5000 });
  await rejects(openEnvelope(old, { recipient: b.keys, senderEntry: a.entry }), 'EXPIRED');
});

test('controllers can seal envelopes with their device keys', async () => {
  const phone = await makeController('phone'), node = await makeNode('desk');
  const inner = { kind: 'query', id: 'q1', from: { controller: phone.device.id }, body: { what: 'queue' } };
  const env = await sealEnvelope({ meshId: 'mesh', sender: phone.device, recipient: node.entry, inner });
  assert.deepEqual(await openEnvelope(env, { recipient: node.keys, senderEntry: phone.entry }), inner);
});

test('WebAuthn assertions require the exact challenge, origin, user verification and a rising counter', async () => {
  const auth = await createAuthenticator(), challenge = randomBytes(32);
  const ok = await auth.assert(challenge);
  assert.equal((await verifyAssertion({ assertion: ok, passkey: auth.passkey, challenge })).signCount, 1);
  await rejects(verifyAssertion({ assertion: ok, passkey: auth.passkey, challenge, lastSignCount: 1 }), 'SIGN_COUNT');
  await rejects(verifyAssertion({ assertion: await auth.assert(randomBytes(32)), passkey: auth.passkey, challenge }), 'CHALLENGE_MISMATCH');
  await rejects(verifyAssertion({ assertion: await auth.assert(challenge, { flags: 0x01 }), passkey: auth.passkey, challenge }), 'USER_NOT_VERIFIED');
  await rejects(verifyAssertion({ assertion: await auth.assert(challenge, { clientOrigin: 'https://evil.example' }), passkey: auth.passkey, challenge }), 'BAD_ORIGIN');
  await rejects(verifyAssertion({ assertion: await auth.assert(challenge, { type: 'webauthn.create' }), passkey: auth.passkey, challenge }), 'BAD_ASSERTION');
  const other = await createAuthenticator();
  await rejects(verifyAssertion({ assertion: { ...(await other.assert(challenge)), credentialId: auth.passkey.credentialId }, passkey: auth.passkey, challenge }), 'BAD_SIGNATURE');
  // Synced passkeys report a zero counter; that is accepted while it stays zero.
  const synced = await createAuthenticator({ counting: false });
  for (let i = 0; i < 2; i++) await verifyAssertion({ assertion: await synced.assert(challenge), passkey: synced.passkey, challenge });
  assert.throws(() => derToRaw(Uint8Array.of(0x30, 1, 2)), /DER/);
});

test('roster chain: genesis, enrollment binding, updates, gaps, forks and revoked signers', async () => {
  const phone = await makeController('phone'), backup = await makeController('backup');
  const desk = await makeNode('desk'), laptop = await makeNode('laptop');
  const genesis = genesisRoster({ nodes: [desk], controllers: [phone] });
  const g = await signRoster(genesis, phone);
  const { meshId } = await verifyGenesis(g);
  assert.equal(meshId, await meshIdOf(genesis));

  const code = randomBytes(16), mac = await enrollmentMac(code, genesis);
  await checkEnrollment(genesis, { node: desk.entry, enrollCode: code, mac });
  await rejects(checkEnrollment(genesis, { node: desk.entry, enrollCode: randomBytes(16), mac }), 'ENROLLMENT_MAC');
  await rejects(checkEnrollment(genesis, { node: laptop.entry, enrollCode: code, mac }), 'ENROLLMENT_KEYS');

  const v2 = await nextRoster(genesis, meshId, r => { r.nodes.push(laptop.entry); r.controllers.push(backup.entry); });
  const s2 = await signRoster(v2, phone);
  await verifyUpdate(genesis, s2, { meshId });
  await rejects(verifyUpdate(genesis, await signRoster(v2, backup), { meshId }), 'UNAUTHORIZED_SIGNER');
  const v3 = await nextRoster(v2, meshId, r => { r.controllers = r.controllers.filter(c => c.controllerId !== phone.entry.controllerId); r.revoked.push({ id: phone.entry.controllerId, at: '2026-12-16T02:00:00Z', reason: 'lost' }); });
  const s3 = await signRoster(v3, backup);
  await rejects(verifyUpdate(genesis, s3, { meshId }), 'ROSTER_GAP');
  const { roster } = await verifyChain([g, s2, s3]);
  assert.equal(roster.version, 3);
  // The revoked phone can no longer sign roster v4.
  const v4 = await nextRoster(v3, meshId, r => { r.nodes = r.nodes.filter(n => n.name !== 'laptop'); });
  await rejects(verifyUpdate(v3, await signRoster(v4, phone), { meshId }), 'UNAUTHORIZED_SIGNER');
  const fork = { ...v4, prev: v4.prev.replace(/^./, c => c === 'A' ? 'B' : 'A') };
  await rejects(verifyUpdate(v3, await signRoster(fork, backup), { meshId }), 'ROSTER_FORK');
  const empty = await nextRoster(v3, meshId, r => { r.controllers = []; });
  await rejects(verifyUpdate(v3, await signRoster(empty, backup), { meshId }), 'NO_CONTROLLER');
  const rotated = await nextRoster(v3, meshId, r => { r.nodes[0] = { ...r.nodes[0], boxPub: laptop.entry.boxPub }; r.nodes = r.nodes.slice(0, 1); });
  await verifyUpdate(v3, await signRoster(rotated, backup), { meshId }); // box keys are not bound to the id; signPub is
  const badId = await nextRoster(v3, meshId, r => { r.nodes[0] = { ...r.nodes[0], signPub: laptop.entry.signPub }; r.nodes = r.nodes.slice(0, 1); });
  await rejects(verifyUpdate(v3, await signRoster(badId, backup), { meshId }), 'BAD_MEMBER');
});

test('controller commands need a fresh, single-use, user-verified approval for this node', async () => {
  const phone = await makeController('phone'), desk = await makeNode('desk');
  const roster = genesisRoster({ nodes: [desk], controllers: [phone] });
  const meshId = await meshIdOf(roster), now = Date.now();
  const used = new Map();
  const state = { seen: nonce => used.has(nonce), remember: (nonce, until) => used.set(nonce, until), signCounts: {} };
  const base = { meshId, id: 'cmd-1', action: 'decision.answer', target: { node: desk.keys.id, object: 'dec-1' }, params: { option: 'B' },
    nonce: b64u(randomBytes(16)), issuedAt: now, expiresAt: now + 60000, rosterVersion: 1 };
  const verify = (command, extra = {}) => verifyCommand(command, { roster, meshId, nodeId: desk.keys.id, state, now, ...extra });

  const signed = await signCommand(phone, base);
  await verify(signed);
  await rejects(verify(signed), 'REPLAYED');
  await rejects(verify({ ...(await signCommand(phone, { ...base, nonce: b64u(randomBytes(16)) })), params: { option: 'C' } }), 'CHALLENGE_MISMATCH');
  await rejects(verify(await signCommand(phone, { ...base, nonce: b64u(randomBytes(16)) }), { now: now + 120000 }), 'EXPIRED');
  await rejects(verify(await signCommand(phone, { ...base, nonce: b64u(randomBytes(16)), expiresAt: now + 3600000 })), 'BAD_TTL');
  await rejects(verify(await signCommand(phone, { ...base, nonce: b64u(randomBytes(16)), target: { node: 'n_other' } })), 'WRONG_TARGET');
  await rejects(verify(await signCommand(phone, { ...base, action: 'permission.approve' })), 'LOCAL_ONLY');
  const unsigned = { kind: 'command', from: { controller: phone.entry.controllerId }, ...base, nonce: b64u(randomBytes(16)) };
  await rejects(verify(unsigned), 'BAD_ASSERTION');
  // Read-only queries need only the controller's relay identity.
  await verify({ ...unsigned, action: 'query' });
  const stranger = await makeController('stranger');
  await rejects(verify(await signCommand(stranger, { ...base, nonce: b64u(randomBytes(16)) })), 'UNAUTHORIZED_SIGNER');
});
