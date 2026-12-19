// Protocol 2 building blocks, offline: v2 envelopes, Web Push, passkey registration,
// relay slots, mixed protocol 1/2 meshes, push scheduling and recovery.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startRelay } from '../../src/relay/relay-server.mjs';
import { sealEnvelope, openEnvelope, checkOuter } from '../../src/relay/envelope.mjs';
import { checkSubscription, encryptPayload, decryptPayload, vapidHeader, sendPush, vapidKeysFromJwk } from '../../src/relay/web-push.mjs';
import { passkeyFromRegistration, registrationOptions, noneAttestation } from '../../src/controller/passkey.mjs';
import { Controller } from '../../src/controller/controller.mjs';
import { MemoryStore } from '../../src/controller/store.mjs';
import { b64u, fromB64u } from '../../src/relay/encoding.mjs';
import { sign, authPayload } from '../../src/relay/keys.mjs';
import { recoverChallenge } from '../../src/relay/rpc.mjs';
import { WebSocket } from 'ws';
import { makeNode, makeController, genesisRoster, signRoster, connect, webAuthenticator, RP_ID, ORIGIN } from './relay-fixtures.mjs';

const TOKEN = 'mesh-token';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function login(relay, meshId, keys, { protocol = 2, features = ['slot', 'rpc'] } = {}) {
  const client = connect(relay.url);
  const challenge = await client.next('challenge');
  const ts = Date.now();
  client.send({ t: 'auth', meshId, id: keys.id, ts, ...(protocol === 2 ? { protocol, features } : {}),
    sig: b64u(await sign(keys, authPayload({ relayOrigin: challenge.relayOrigin, nonce: challenge.nonce, meshId, id: keys.id, ts }))) });
  client.ready = await client.next(frame => frame.t === 'ready' || frame.t === 'error');
  client.challenge = challenge;
  return client;
}
async function mesh(options = {}) {
  const relay = await startRelay({ relayOrigin: ORIGIN, meshCreationToken: TOKEN, ...options });
  const desk = await makeNode('desk'), laptop = await makeNode('laptop'), phone = await makeController('phone');
  const roster = genesisRoster({ nodes: [desk, laptop], controllers: [phone] });
  const setup = connect(relay.url); await setup.next('challenge');
  setup.send({ t: 'genesis', token: TOKEN, signed: await signRoster(roster, phone) });
  const meshId = (await setup.next('mesh')).meshId; setup.close();
  return { relay, meshId, desk, laptop, phone };
}
const phoneKeys = phone => phone.device;
const state = (from, body = {}) => ({ kind: 'state', id: crypto.randomUUID(), from: { node: from.keys.id }, at: new Date().toISOString(), body });

test('v2 envelopes carry slot, seq and notify, signed and checked', async () => {
  const { relay, meshId, desk, phone } = await mesh();
  try {
    const env = await sealEnvelope({ meshId, sender: desk.keys, recipient: phone.entry, inner: state(desk, { ok: true }), slot: 'state', seq: 5 });
    assert.equal(env.v, 2); assert.equal(env.slot, 'state'); assert.equal(env.seq, 5);
    assert.equal((await openEnvelope(env, { recipient: phone.device, senderEntry: desk.entry })).body.ok, true);
    // The slot fields are signed: changing seq breaks the signature.
    await assert.rejects(openEnvelope({ ...env, seq: 6 }, { recipient: phone.device, senderEntry: desk.entry }));
    const plain = await sealEnvelope({ meshId, sender: desk.keys, recipient: phone.entry, inner: state(desk) });
    assert.equal(plain.v, 1); assert.equal(plain.slot, undefined);
    assert.throws(() => checkOuter({ ...plain, slot: 'state', seq: 1 }), error => error.code === 'BAD_ENVELOPE');
    assert.throws(() => checkOuter({ ...env, seq: undefined }), error => error.code === 'BAD_ENVELOPE');
    assert.throws(() => checkOuter({ ...env, slot: 'Bad Slot' }), error => error.code === 'BAD_SLOT');
    await assert.rejects(sealEnvelope({ meshId, sender: phone.device, recipient: desk.entry, inner: { kind: 'x', id: '1', from: { controller: phone.device.id } }, notify: true }), error => error.code === 'BAD_NOTIFY');
    await assert.rejects(sealEnvelope({ meshId, sender: desk.keys, recipient: phone.entry, inner: state(desk, { pad: 'x'.repeat(60000) }), slot: 'state', seq: 1 }), error => error.code === 'ENVELOPE_TOO_LARGE');
  } finally { await relay.close(); }
});

test('Web Push: allowlisted endpoints, RFC 8291 payloads a browser can read, VAPID, gone subscriptions', async () => {
  const browser = crypto.createECDH('prime256v1'); browser.generateKeys();
  const keys = { p256dh: b64u(browser.getPublicKey()), auth: b64u(crypto.randomBytes(16)) };
  const good = checkSubscription({ endpoint: 'https://web.push.apple.com/QGabc', keys });
  assert.equal(good.endpoint, 'https://web.push.apple.com/QGabc');
  assert.ok(checkSubscription({ endpoint: 'https://wns2-par02p.notify.windows.com/w/?token=1', keys }));
  for (const endpoint of ['https://evil.example/push', 'http://web.push.apple.com/x', 'https://web.push.apple.com:8443/x', 'https://user@fcm.googleapis.com/x', 'https://127.0.0.1/x'])
    assert.throws(() => checkSubscription({ endpoint, keys }), error => error.code === 'PUSH_ENDPOINT_REJECTED', endpoint);
  assert.throws(() => checkSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { ...keys, auth: b64u(Buffer.alloc(8)) } }), error => error.code === 'PUSH_ENDPOINT_REJECTED');

  const body = encryptPayload(JSON.stringify({ pending: 3 }), keys);
  assert.deepEqual(JSON.parse(decryptPayload(body, { privateKey: browser.getPrivateKey(), ...keys })), { pending: 3 });
  assert.ok(!body.includes(Buffer.from('pending')));

  const vapid = vapidKeysFromJwk(crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' }));
  const header = vapidHeader('https://web.push.apple.com/QGabc', vapid, 'https://relay.example.net', Date.parse('2026-12-19T00:00:00Z'));
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header);
  const [h, p, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(fromB64u(p)).toString()), { aud: 'https://web.push.apple.com', exp: Date.parse('2026-12-19T12:00:00Z') / 1000, sub: 'https://relay.example.net' });
  const publicKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(fromB64u(k).slice(1, 33)), y: b64u(fromB64u(k).slice(33)) }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(fromB64u(s))));

  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, init }); return { status: seen.length === 1 ? 201 : 410 }; };
  assert.deepEqual(await sendPush(good, { pending: 1 }, { vapid, subject: ORIGIN, fetchImpl }), { status: 201, gone: false });
  assert.deepEqual(await sendPush(good, { pending: 1 }, { vapid, subject: ORIGIN, fetchImpl }), { status: 410, gone: true });
  assert.equal(seen[0].init.headers['Content-Encoding'], 'aes128gcm'); assert.equal(seen[0].init.headers.TTL, '86400');
});

test('passkey registrations are checked: challenge, origin, user verification, ES256 and no extensions', async () => {
  const auth = await webAuthenticator();
  const passkey = await auth.register({ userName: 'phone' });
  assert.deepEqual(passkey, { credentialId: auth.state.credentialId, publicKeyCose: auth.state.publicKeyCose, rpId: RP_ID, origins: [ORIGIN] });
  const options = registrationOptions({ rpId: RP_ID, userName: 'phone' });
  assert.deepEqual(options.pubKeyCredParams, [{ type: 'public-key', alg: -7 }]);
  assert.equal(options.authenticatorSelection.userVerification, 'required'); assert.equal(options.attestation, 'none');
  const client = (challenge, origin = ORIGIN, type = 'webauthn.create') => b64u(new TextEncoder().encode(JSON.stringify({ type, challenge: b64u(challenge), origin })));
  const attestation = async flags => b64u(await noneAttestation({ rpId: RP_ID, credentialId: auth.state.credentialId, publicKeyCose: auth.state.publicKeyCose, ...(flags ? { flags } : {}) }));
  const check = async (registration, challenge = options.challenge) => passkeyFromRegistration(registration, { rpId: RP_ID, origin: ORIGIN, challenge });
  await assert.rejects(check({ attestationObject: await attestation(), clientDataJSON: client(new Uint8Array(32)) }), error => error.code === 'CHALLENGE_MISMATCH');
  await assert.rejects(check({ attestationObject: await attestation(), clientDataJSON: client(options.challenge, 'https://evil.example') }), error => error.code === 'BAD_ORIGIN');
  await assert.rejects(check({ attestationObject: await attestation(), clientDataJSON: client(options.challenge, ORIGIN, 'webauthn.get') }), error => error.code === 'BAD_REGISTRATION');
  await assert.rejects(check({ attestationObject: await attestation(0x41), clientDataJSON: client(options.challenge) }), error => error.code === 'USER_NOT_VERIFIED');
  await assert.rejects(check({ attestationObject: await attestation(0xc5), clientDataJSON: client(options.challenge) }), error => error.code === 'BAD_REGISTRATION');
  await assert.rejects(passkeyFromRegistration({ attestationObject: await attestation(), clientDataJSON: client(options.challenge) }, { rpId: 'other.example', origin: ORIGIN, challenge: options.challenge }), error => error.code === 'BAD_RP');
});

test('state slots keep only the newest seq, survive take and come back on every login', async () => {
  const { relay, meshId, desk, phone } = await mesh();
  try {
    const node = await login(relay, meshId, desk.keys);
    assert.equal(node.ready.protocol, 2); assert.deepEqual(node.challenge.protocols, [1, 2]);
    const put = async (seq, body) => {
      const env = await sealEnvelope({ meshId, sender: desk.keys, recipient: phone.entry, inner: state(desk, body), slot: 'state', seq });
      node.send({ t: 'put', env });
      return { env, answer: await node.next(frame => frame.eid === env.eid) };
    };
    assert.equal((await put(10, { n: 10 })).answer.t, 'stored');
    const newest = await put(11, { n: 11 });
    assert.equal(newest.answer.t, 'stored');
    const stale = await put(11, { n: 'again' });
    assert.equal(stale.answer.code, 'STALE_SLOT');
    // Retrying the same envelope is idempotent.
    node.send({ t: 'put', env: newest.env }); assert.equal((await node.next(frame => frame.eid === newest.env.eid)).t, 'stored');

    const first = await login(relay, meshId, phoneKeys(phone));
    const delivered = await first.next('deliver');
    assert.equal(delivered.env.seq, 11);
    assert.equal((await openEnvelope(delivered.env, { recipient: phone.device, senderEntry: desk.entry })).body.n, 11);
    first.send({ t: 'take', eid: delivered.env.eid });
    assert.deepEqual(await first.next('taken'), { t: 'taken', eid: delivered.env.eid, removed: false, kept: true });
    first.close(); await sleep(50);
    // A new device (or the same one after a reload) gets the slot again.
    const again = await login(relay, meshId, phoneKeys(phone));
    assert.equal((await again.next('deliver')).env.seq, 11);
    again.close(); node.close();
  } finally { await relay.close(); }
});

test('protocol 1 and 2 members share a mesh: each gets frames it understands', async () => {
  const { relay, meshId, desk, laptop } = await mesh();
  try {
    const old = await login(relay, meshId, laptop.keys, { protocol: 1 });
    assert.equal(old.ready.protocol, undefined); assert.deepEqual(old.ready.online, []);
    const fresh = await login(relay, meshId, desk.keys, { features: ['slot', 'rpc', 'command', 'Bad Feature'] });
    assert.deepEqual(fresh.ready.online, [{ id: laptop.keys.id, protocol: 1, features: [] }]);
    const presence = await old.next('presence');
    assert.equal(presence.id, desk.keys.id); assert.equal(presence.online, true); assert.equal(presence.protocol, undefined);
    // A v2 envelope waits for a protocol 2 connection; a v1 envelope goes through.
    const v2 = await sealEnvelope({ meshId, sender: desk.keys, recipient: laptop.entry, inner: { kind: 'state', id: '1', from: { node: desk.keys.id } }, slot: 'state', seq: 1 });
    fresh.send({ t: 'put', env: v2 }); await fresh.next('stored');
    const v1 = await sealEnvelope({ meshId, sender: desk.keys, recipient: laptop.entry, inner: { kind: 'message', id: '2', from: { node: desk.keys.id } } });
    fresh.send({ t: 'put', env: v1 }); await fresh.next('stored');
    assert.equal((await old.next('deliver')).env.eid, v1.eid);
    // An old client cannot send v2 envelopes.
    const back = await sealEnvelope({ meshId, sender: laptop.keys, recipient: desk.entry, inner: { kind: 'state', id: '3', from: { node: laptop.keys.id } }, slot: 'state', seq: 1 });
    old.send({ t: 'put', env: back });
    assert.equal((await old.next('rejected')).code, 'BAD_VERSION');
    old.close(); await sleep(50);
    const upgraded = await login(relay, meshId, laptop.keys);
    assert.equal((await upgraded.next('deliver')).env.eid, v1.eid);
    assert.equal((await upgraded.next('deliver')).env.eid, v2.eid);
    const left = await fresh.next('presence');
    assert.deepEqual([left.id, left.online, left.protocol], [laptop.keys.id, false, 1]);
    upgraded.close(); fresh.close();
  } finally { await relay.close(); }
});

test('notify envelopes for an offline controller send one coalesced push; only controllers subscribe', async () => {
  const pushes = [];
  const vapid = vapidKeysFromJwk(crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' }));
  const fetchImpl = async (url, init) => { pushes.push({ url, body: init.body }); return { status: 201 }; };
  const { relay, meshId, desk, phone } = await mesh({ push: { vapid, fetchImpl }, limits: { pushIntervalMs: 5000, pushDelayMs: 100 } });
  try {
    const browser = crypto.createECDH('prime256v1'); browser.generateKeys();
    const keys = { p256dh: b64u(browser.getPublicKey()), auth: b64u(crypto.randomBytes(16)) };
    const controller = await login(relay, meshId, phoneKeys(phone));
    assert.equal(controller.ready.push.vapidPublicKey, vapid.publicKey);
    controller.send({ t: 'push.subscribe', subscription: { endpoint: 'https://evil.example/x', keys } });
    assert.equal((await controller.next('error')).code, 'PUSH_ENDPOINT_REJECTED');
    controller.send({ t: 'push.subscribe', subscription: { endpoint: 'https://web.push.apple.com/QGphone', keys } });
    await controller.next('push.ok');
    const node = await login(relay, meshId, desk.keys);
    node.send({ t: 'push.subscribe', subscription: { endpoint: 'https://web.push.apple.com/QGnode', keys } });
    assert.equal((await node.next('error')).code, 'NOT_A_CONTROLLER');

    const alert = async () => {
      const env = await sealEnvelope({ meshId, sender: desk.keys, recipient: phone.entry, notify: true,
        inner: { kind: 'alert', id: crypto.randomUUID(), from: { node: desk.keys.id }, alertId: crypto.randomUUID(), status: 'open', category: 'decision' } });
      node.send({ t: 'put', env }); await node.next(frame => frame.t === 'stored' && frame.eid === env.eid);
      return env;
    };
    // Online: delivered directly, no push.
    await alert(); await controller.next('deliver'); await sleep(50);
    assert.equal(pushes.length, 0);
    controller.close(); await sleep(50);
    await alert(); await alert(); await alert();
    await sleep(400);
    assert.equal(pushes.length, 1, 'three notices, one push');
    assert.equal(pushes[0].url, 'https://web.push.apple.com/QGphone');
    // 4 notify envelopes wait (the first was delivered but not taken).
    assert.deepEqual(JSON.parse(decryptPayload(pushes[0].body, { privateKey: browser.getPrivateKey(), ...keys })), { pending: 4 });
    node.close();
  } finally { await relay.close(); }
});

test('a controller that lost its device keys recovers the mesh with its passkey', async () => {
  const relay = await startRelay({ relayOrigin: ORIGIN, meshCreationToken: TOKEN });
  try {
    const authenticator = await webAuthenticator();
    const phone = await Controller.setup({ store: new MemoryStore(), authenticator, name: 'phone', relayUrl: relay.url, relayOrigin: ORIGIN, WebSocketImpl: WebSocket });
    const desk = await makeNode('desk');
    // A mesh with one machine (enrollment is covered elsewhere): genesis by the controller.
    const roster = { ...genesisRoster({ nodes: [desk], controllers: [{ entry: phone.entry }] }) };
    const signed = await phone.signRoster(roster);
    const setup = connect(relay.url); await setup.next('challenge');
    setup.send({ t: 'genesis', token: TOKEN, signed }); const meshId = (await setup.next('mesh')).meshId; setup.close();
    await phone.saveChain([signed]);
    const node = await login(relay, meshId, desk.keys);

    // The browser storage is gone; a stranger's passkey finds nothing.
    const stranger = await webAuthenticator();
    await assert.rejects(Controller.recover({ store: new MemoryStore(), authenticator: stranger, relayUrl: relay.url, relayOrigin: ORIGIN, WebSocketImpl: WebSocket }), error => error.code === 'RECOVER_FAILED');
    const store = new MemoryStore();
    const restored = await Controller.recover({ store, authenticator, relayUrl: relay.url, relayOrigin: ORIGIN, WebSocketImpl: WebSocket });
    assert.equal(authenticator.calls.at(-2), null, 'the first prompt lets the person pick the passkey');
    assert.notEqual(restored.keys.id, phone.keys.id);
    assert.equal(restored.roster.version, 2);
    assert.deepEqual(restored.roster.controllers.map(c => c.controllerId), [restored.keys.id]);
    assert.equal(restored.roster.revoked[0].id, phone.keys.id);
    assert.equal(restored.entry.passkey.credentialId, authenticator.state.credentialId);
    // The machine sees the new roster; the old device keys no longer log in; the new ones do.
    const update = await node.next('roster');
    assert.equal(update.chain[0].roster.version, 2);
    assert.equal((await login(relay, meshId, phone.keys)).ready.code, 'NOT_A_MEMBER');
    await restored.connect(); restored.close();
    node.close();
    // roster.submit and recover.begin are once per connection.
    const again = connect(relay.url); const challenge = await again.next('challenge');
    const webauthn = await authenticator.assert(await recoverChallenge({ relayOrigin: challenge.relayOrigin, nonce: challenge.nonce }));
    again.send({ t: 'recover.begin', credentialId: webauthn.credentialId, webauthn }); await again.next('recover.chains');
    again.send({ t: 'recover.begin', credentialId: webauthn.credentialId, webauthn });
    assert.equal((await again.next('error')).code, 'RATE_LIMITED');
    again.close();
  } finally { await relay.close(); }
});
