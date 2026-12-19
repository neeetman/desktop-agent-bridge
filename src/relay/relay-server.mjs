// Public relay (docs/multi-node-relay.md §6): authenticated store-and-forward of
// sealed envelopes, presence, and roster chains. It never holds session keys and
// cannot read, forge or replay envelopes. Run behind a TLS-terminating proxy.
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { fromB64u, randomBytes, b64u, ProtocolError, fail, isObject } from './encoding.mjs';
import { verifyMemberSignature, nodeIdFor, authPayload } from './keys.mjs';
import { checkOuter, verifyOuter, envelopeSize, LIMITS } from './envelope.mjs';
import { verifyGenesis, verifyUpdate, verifyChain, member, isRevoked } from './roster.mjs';
import { verifyAssertion } from './webauthn.mjs';
import { recoverChallenge } from './rpc.mjs';
import { checkSubscription, sendPush, loadVapidKeys, PUSH_HOSTS } from './web-push.mjs';

export const RELAY_LIMITS = Object.freeze({ ...LIMITS, mailboxBytes: 64 * 1024 * 1024, mailboxCount: 10000, authTimeoutMs: 10000, enrollTimeoutMs: 15 * 60 * 1000, maxFrameBytes: 1024 * 1024,
  slotsPerPair: 16, pushIntervalMs: 60000, pushDelayMs: 2000, preAuthPerMinute: 5 });
// Protocol 2 (§6.1.1). Protocol 1 clients keep the original frames.
export const PROTOCOLS = Object.freeze([1, 2]);
const FEATURE = /^[a-z][a-z0-9.-]{0,31}$/;

export { authPayload };

function openDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS rosters (mesh_id TEXT NOT NULL, version INTEGER NOT NULL, signed TEXT NOT NULL, PRIMARY KEY (mesh_id, version));
    CREATE TABLE IF NOT EXISTS envelopes (eid TEXT PRIMARY KEY, mesh_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, size INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS envelopes_mailbox ON envelopes (mesh_id, recipient, created_at);
    CREATE TABLE IF NOT EXISTS slots (mesh_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL, slot TEXT NOT NULL, seq INTEGER NOT NULL,
      eid TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (mesh_id, sender, recipient, slot));
    CREATE TABLE IF NOT EXISTS push_subscriptions (mesh_id TEXT NOT NULL, controller TEXT NOT NULL, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (mesh_id, controller));`);
  // Relays deployed with protocol 1 have no notify column yet.
  if (!db.prepare('PRAGMA table_info(envelopes)').all().some(column => column.name === 'notify')) db.exec('ALTER TABLE envelopes ADD COLUMN notify INTEGER NOT NULL DEFAULT 0');
  return db;
}

export async function startRelay({
  dbPath = ':memory:', host = '127.0.0.1', port = 0, relayOrigin, meshCreationToken,
  limits: overrides = {}, now = () => Date.now(), log = () => {},
  // push: {vapid: {privateKey, publicKey} | vapidFile, subject?, fetchImpl?, hosts?}; omit to run without Web Push.
  push = null,
} = {}) {
  if (!relayOrigin) throw new Error('relayOrigin is required (the public https origin clients sign into)');
  const limits = { ...RELAY_LIMITS, ...overrides };
  const db = openDatabase(dbPath);
  const sql = {
    chain: db.prepare('SELECT signed FROM rosters WHERE mesh_id = ? AND version > ? ORDER BY version'),
    meshes: db.prepare('SELECT DISTINCT mesh_id FROM rosters'),
    addRoster: db.prepare('INSERT INTO rosters (mesh_id, version, signed) VALUES (?, ?, ?)'),
    put: db.prepare('INSERT OR IGNORE INTO envelopes (eid, mesh_id, sender, recipient, created_at, expires_at, size, body, notify) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    slot: db.prepare('SELECT seq, eid, body FROM slots WHERE mesh_id = ? AND sender = ? AND recipient = ? AND slot = ?'),
    slotCount: db.prepare('SELECT COUNT(*) AS count FROM slots WHERE mesh_id = ? AND sender = ? AND recipient = ?'),
    putSlot: db.prepare('INSERT OR REPLACE INTO slots (mesh_id, sender, recipient, slot, seq, eid, expires_at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    slotByEid: db.prepare('SELECT 1 FROM slots WHERE eid = ? AND recipient = ? AND mesh_id = ?'),
    slotsFor: db.prepare('SELECT body FROM slots WHERE mesh_id = ? AND recipient = ? AND expires_at > ? ORDER BY sender, slot'),
    dropSlots: db.prepare('DELETE FROM slots WHERE mesh_id = ? AND (recipient = ? OR sender = ?)'),
    expireSlots: db.prepare('DELETE FROM slots WHERE expires_at <= ?'),
    notifyCount: db.prepare('SELECT COUNT(*) AS count FROM envelopes WHERE mesh_id = ? AND recipient = ? AND notify = 1 AND expires_at > ?'),
    subscribe: db.prepare('INSERT OR REPLACE INTO push_subscriptions (mesh_id, controller, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    subscription: db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE mesh_id = ? AND controller = ?'),
    unsubscribe: db.prepare('DELETE FROM push_subscriptions WHERE mesh_id = ? AND controller = ?'),
    get: db.prepare('SELECT body FROM envelopes WHERE eid = ?'),
    pending: db.prepare('SELECT body FROM envelopes WHERE mesh_id = ? AND recipient = ? AND expires_at > ? ORDER BY created_at, eid'),
    usage: db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM envelopes WHERE mesh_id = ? AND recipient = ?'),
    take: db.prepare('DELETE FROM envelopes WHERE eid = ? AND recipient = ? AND mesh_id = ?'),
    dropMailbox: db.prepare('DELETE FROM envelopes WHERE mesh_id = ? AND (recipient = ? OR sender = ?)'),
    expire: db.prepare('DELETE FROM envelopes WHERE expires_at <= ?'),
  };

  // meshId -> {roster, signCounts}; rebuilt from stored chains so a tampered database cannot add members.
  const meshes = new Map(), online = new Map(), enrolling = new Map();
  for (const { mesh_id: meshId } of sql.meshes.all()) {
    const chain = sql.chain.all(meshId, 0).map(row => JSON.parse(row.signed));
    const signCounts = {};
    const verified = await verifyChain(chain, { signCounts });
    if (verified.meshId !== meshId) throw new Error(`stored roster chain does not hash to mesh ${meshId}`);
    meshes.set(meshId, { roster: verified.roster, signCounts });
  }
  const peers = meshId => online.get(meshId) ?? online.set(meshId, new Map()).get(meshId);
  const send = (socket, frame) => { if (socket.readyState === 1) socket.send(JSON.stringify(frame)); };
  const broadcast = (meshId, frame, except) => { for (const [id, socket] of peers(meshId)) if (id !== except) send(socket, typeof frame === 'function' ? frame(socket) : frame); };
  const describe = socket => ({ id: socket.memberId, protocol: socket.dabProtocol, features: socket.dabFeatures });
  // A protocol 1 client cannot parse v2 envelopes; they wait until it reconnects with protocol 2.
  const deliverable = (socket, env) => env.v === 1 || socket.dabProtocol >= 2;
  const relayFeatures = ['slot', 'notify', 'recover', ...(push ? ['push'] : [])];

  const vapid = push ? (push.vapid ?? loadVapidKeys(push.vapidFile ?? path.join(path.dirname(path.resolve(dbPath === ':memory:' ? '.' : dbPath)), 'vapid.json'))) : null;
  const pushHosts = push?.hosts ?? PUSH_HOSTS, lastPush = new Map(), pushTimers = new Map();
  async function pushNow(meshId, controllerId) {
    const key = `${meshId}|${controllerId}`; pushTimers.delete(key);
    const row = sql.subscription.get(meshId, controllerId);
    if (!row || peers(meshId).has(controllerId)) return;
    const { count } = sql.notifyCount.get(meshId, controllerId, now());
    if (!count) return;
    lastPush.set(key, now());
    try {
      const result = await sendPush({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, { pending: count },
        { vapid, subject: push.subject ?? relayOrigin, fetchImpl: push.fetchImpl, now: now() });
      if (result.gone) { sql.unsubscribe.run(meshId, controllerId); log({ event: 'push.gone', meshId, controller: controllerId }); }
      else log({ event: 'push.sent', meshId, controller: controllerId, status: result.status });
    } catch (error) { log({ event: 'push.failed', meshId, controller: controllerId, error: error.message }); }
  }
  // A short delay gathers a burst into one push, and at most one goes out per pushIntervalMs.
  function schedulePush(meshId, controllerId) {
    if (!push) return;
    const key = `${meshId}|${controllerId}`;
    if (pushTimers.has(key)) return;
    const wait = Math.max(limits.pushDelayMs, (lastPush.get(key) ?? -Infinity) + limits.pushIntervalMs - now());
    const timer = setTimeout(() => { void pushNow(meshId, controllerId); }, wait);
    timer.unref?.(); pushTimers.set(key, timer);
  }

  function deliverPending(socket) {
    for (const row of sql.pending.all(socket.meshId, socket.memberId, now())) {
      const env = JSON.parse(row.body);
      if (deliverable(socket, env)) send(socket, { t: 'deliver', env });
    }
    if (socket.dabProtocol >= 2) for (const row of sql.slotsFor.all(socket.meshId, socket.memberId, now())) send(socket, { t: 'deliver', env: JSON.parse(row.body) });
  }

  // Login-free frames that touch the database are rate limited per source address.
  const preAuth = new Map();
  function preAuthAllowed(socket, kind) {
    if (socket.used?.has(kind)) fail('RATE_LIMITED', `${kind} is allowed once per connection`);
    (socket.used ??= new Set()).add(kind);
    const minute = Math.floor(now() / 60000), entry = preAuth.get(socket.address);
    const count = entry?.minute === minute ? entry.count + 1 : 1;
    preAuth.set(socket.address, { minute, count });
    if (count > limits.preAuthPerMinute) fail('RATE_LIMITED', 'too many attempts; wait a minute');
  }

  async function onGenesis(socket, frame) {
    if (!meshCreationToken || frame.token !== meshCreationToken) fail('MESH_CREATION_DENIED', 'this relay does not accept new meshes with that token');
    const signCounts = {};
    const { meshId, roster } = await verifyGenesis(frame.signed, { signCounts });
    if (!meshes.has(meshId)) {
      sql.addRoster.run(meshId, 1, JSON.stringify(frame.signed));
      meshes.set(meshId, { roster, signCounts });
      log({ event: 'mesh.created', meshId });
    }
    send(socket, { t: 'mesh', meshId });
  }

  // §5: a node that is not a member yet waits for the controller's signed roster.
  // It proves it holds the key in its QR code; the relay only forwards the offer.
  async function onEnrollWait(socket, frame) {
    const signPub = fromB64u(String(frame.signPub ?? ''), 'signPub');
    if (signPub.length !== 32 || frame.nodeId !== await nodeIdFor(signPub)) fail('BAD_MEMBER', 'nodeId does not match signPub');
    if (!Number.isSafeInteger(frame.ts) || Math.abs(frame.ts - now()) > limits.skewMs) fail('CLOCK_SKEW', 'enrollment timestamp is outside the allowed clock skew');
    const signed = authPayload({ relayOrigin, nonce: socket.nonce, meshId: 'enroll', id: frame.nodeId, ts: frame.ts });
    if (typeof frame.sig !== 'string' || !await verifyMemberSignature({ nodeId: frame.nodeId, signPub: frame.signPub }, signed, fromB64u(frame.sig, 'sig'))) fail('BAD_SIGNATURE', 'enrollment signature is invalid');
    clearTimeout(socket.authTimer);
    socket.authTimer = setTimeout(() => socket.close(4000, 'enrollment timeout'), limits.enrollTimeoutMs);
    const previous = enrolling.get(frame.nodeId);
    if (previous && previous !== socket) previous.close(4001, 'replaced by a newer connection');
    enrolling.set(frame.nodeId, socket); socket.enrollingId = frame.nodeId;
    send(socket, { t: 'enroll.waiting', nodeId: frame.nodeId });
  }
  function onEnrollOffer(socket, frame) {
    const target = enrolling.get(frame.nodeId);
    if (!target) fail('NODE_NOT_WAITING', 'that node is not waiting for enrollment');
    if (!isObject(frame.payload) || JSON.stringify(frame.payload).length > limits.maxFrameBytes / 2) fail('BAD_FRAME', 'enrollment payload is missing or too large');
    send(target, { t: 'enroll.offer', payload: frame.payload });
    send(socket, { t: 'enroll.sent', nodeId: frame.nodeId });
    log({ event: 'enroll.offer', nodeId: frame.nodeId });
  }

  async function onAuth(socket, frame) {
    const mesh = meshes.get(frame.meshId);
    if (!mesh) fail('UNKNOWN_MESH', 'unknown mesh');
    const entry = member(mesh.roster, frame.id);
    if (!entry || isRevoked(mesh.roster, frame.id)) fail('NOT_A_MEMBER', 'not an active member of this mesh');
    if (!Number.isSafeInteger(frame.ts) || Math.abs(frame.ts - now()) > limits.skewMs) fail('CLOCK_SKEW', 'auth timestamp is outside the allowed clock skew');
    const signed = authPayload({ relayOrigin, nonce: socket.nonce, meshId: frame.meshId, id: frame.id, ts: frame.ts });
    if (typeof frame.sig !== 'string' || !await verifyMemberSignature(entry, signed, fromB64u(frame.sig, 'sig'))) fail('BAD_SIGNATURE', 'auth signature is invalid');
    clearTimeout(socket.authTimer);
    socket.meshId = frame.meshId; socket.memberId = frame.id;
    socket.dabProtocol = frame.protocol === 2 ? 2 : 1;
    socket.dabFeatures = socket.dabProtocol >= 2 && Array.isArray(frame.features) ? frame.features.filter(f => typeof f === 'string' && FEATURE.test(f)).slice(0, 16) : [];
    const previous = peers(frame.meshId).get(frame.id);
    if (previous && previous !== socket) { previous.replaced = true; previous.close(4001, 'replaced by a newer connection'); }
    peers(frame.meshId).set(frame.id, socket);
    const { count } = sql.usage.get(frame.meshId, frame.id);
    const others = [...peers(frame.meshId).values()].filter(peer => peer !== socket);
    send(socket, socket.dabProtocol >= 2
      ? { t: 'ready', protocol: 2, rosterVersion: mesh.roster.version, pending: count, online: others.map(describe),
          ...(push && frame.id.startsWith('c_') ? { push: { vapidPublicKey: vapid.publicKey } } : {}) }
      : { t: 'ready', rosterVersion: mesh.roster.version, pending: count, online: others.map(peer => peer.memberId) });
    broadcast(frame.meshId, peer => peer.dabProtocol >= 2 ? { t: 'presence', online: true, at: now(), ...describe(socket) } : { t: 'presence', id: frame.id, online: true, at: now() }, frame.id);
    log({ event: 'auth', meshId: frame.meshId, id: frame.id });
    deliverPending(socket);
  }

  async function onPut(socket, frame) {
    const env = frame.env, mesh = meshes.get(socket.meshId);
    const eid = isObject(env) && typeof env.eid === 'string' ? env.eid : undefined;
    try {
      checkOuter(env, { now: now(), limits });
      if (env.v !== 1 && socket.dabProtocol < 2) fail('BAD_VERSION', 'version 2 envelopes need protocol 2');
      if (env.meshId !== socket.meshId) fail('WRONG_MESH', 'envelope belongs to another mesh');
      if (env.from !== socket.memberId) fail('WRONG_SENDER', 'envelope.from must be the authenticated member');
      if (!member(mesh.roster, env.to)) fail('UNKNOWN_RECIPIENT', 'recipient is not an active member');
      await verifyOuter(env, member(mesh.roster, env.from));
      const body = JSON.stringify(env), size = envelopeSize(env);
      if (env.slot !== undefined) return putSlot(socket, env, body);
      const existing = sql.get.get(env.eid);
      if (existing) {
        if (existing.body !== body) fail('DUPLICATE_EID', 'eid was already used for different content');
        return send(socket, { t: 'stored', eid });
      }
      const usage = sql.usage.get(socket.meshId, env.to);
      if (usage.count + 1 > limits.mailboxCount || usage.bytes + size > limits.mailboxBytes) fail('MAILBOX_FULL', 'recipient mailbox is full');
      sql.put.run(env.eid, socket.meshId, env.from, env.to, env.createdAt, env.expiresAt, size, body, env.notify ? 1 : 0);
      log({ event: 'stored', meshId: socket.meshId, eid, from: env.from, to: env.to, size, ...(env.notify ? { notify: true } : {}) });
      send(socket, { t: 'stored', eid });
      const recipient = peers(socket.meshId).get(env.to);
      if (recipient && deliverable(recipient, env)) send(recipient, { t: 'deliver', env });
      else if (env.notify) schedulePush(socket.meshId, env.to);
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      log({ event: 'rejected', meshId: socket.meshId, eid, code: error.code });
      send(socket, { t: 'rejected', eid, code: error.code, message: error.message });
    }
  }

  // §6.4: one envelope per (from, to, slot); a higher seq replaces it, the rest are stale.
  function putSlot(socket, env, body) {
    const existing = sql.slot.get(socket.meshId, env.from, env.to, env.slot);
    if (existing) {
      if (existing.eid === env.eid) {
        if (existing.body !== body) fail('DUPLICATE_EID', 'eid was already used for different content');
        return send(socket, { t: 'stored', eid: env.eid });
      }
      if (env.seq <= existing.seq) fail('STALE_SLOT', `slot ${env.slot} already holds seq ${existing.seq}`);
    } else if (sql.slotCount.get(socket.meshId, env.from, env.to).count >= limits.slotsPerPair) fail('SLOTS_FULL', `at most ${limits.slotsPerPair} slots per sender and recipient`);
    if (sql.get.get(env.eid)) fail('DUPLICATE_EID', 'eid was already used');
    sql.putSlot.run(socket.meshId, env.from, env.to, env.slot, env.seq, env.eid, env.expiresAt, body);
    log({ event: 'slot', meshId: socket.meshId, eid: env.eid, from: env.from, to: env.to, slot: env.slot, seq: env.seq });
    send(socket, { t: 'stored', eid: env.eid });
    const recipient = peers(socket.meshId).get(env.to);
    if (recipient && recipient.dabProtocol >= 2) send(recipient, { t: 'deliver', env });
  }

  // §5.3.2: a controller that lost its device keys proves its passkey and gets its chains back.
  async function onRecoverBegin(socket, frame) {
    preAuthAllowed(socket, 'recover');
    const challenge = await recoverChallenge({ relayOrigin, nonce: socket.nonce }), found = [];
    for (const [meshId, mesh] of meshes) {
      const controller = mesh.roster.controllers.find(entry => entry.passkey.credentialId === frame.credentialId);
      if (!controller) continue;
      try {
        const { signCount } = await verifyAssertion({ assertion: frame.webauthn, passkey: controller.passkey, challenge, lastSignCount: mesh.signCounts[controller.controllerId] ?? 0 });
        mesh.signCounts[controller.controllerId] = signCount;
        found.push({ meshId, chain: sql.chain.all(meshId, 0).map(row => JSON.parse(row.signed)) });
      } catch {}
    }
    log({ event: 'recover', found: found.length });
    if (!found.length) fail('RECOVER_FAILED', 'no mesh accepts this passkey');
    send(socket, { t: 'recover.chains', meshes: found });
  }

  // Also used before login (roster.submit, §5.3.2): the passkey signature is the authorization.
  async function onRoster(socket, frame, meshId = socket.meshId) {
    const mesh = meshes.get(meshId);
    if (!mesh) fail('UNKNOWN_MESH', 'unknown mesh');
    if (!Array.isArray(frame.chain) || !frame.chain.length) fail('BAD_ROSTER', 'chain must list roster updates');
    const signCounts = { ...mesh.signCounts }, accepted = [];
    let roster = mesh.roster;
    for (const signed of frame.chain) {
      if (signed?.roster?.version <= roster.version) continue;
      roster = await verifyUpdate(roster, signed, { meshId, signCounts });
      accepted.push(signed);
    }
    if (accepted.length) {
      db.exec('BEGIN');
      try { for (const signed of accepted) sql.addRoster.run(meshId, signed.roster.version, JSON.stringify(signed)); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
      // Revoked members, and members dropped without revocation (a controller that changed its device keys).
      const ids = list => [...list.nodes.map(node => node.nodeId), ...list.controllers.map(c => c.controllerId)];
      const kept = new Set(ids(roster)), removed = ids(mesh.roster).filter(id => !kept.has(id));
      Object.assign(mesh, { roster, signCounts });
      for (const id of removed) {
        sql.dropMailbox.run(meshId, id, id); sql.dropSlots.run(meshId, id, id); sql.unsubscribe.run(meshId, id);
        const target = peers(meshId).get(id);
        if (target) target.close(4003, 'removed from the roster');
      }
      log({ event: 'roster', meshId, version: roster.version, removed });
      broadcast(meshId, { t: 'roster', chain: accepted });
    }
    send(socket, { t: 'roster.ok', version: roster.version });
  }

  function onPushSubscribe(socket, frame) {
    if (!push) fail('PUSH_UNAVAILABLE', 'this relay does not send push notifications');
    if (!socket.memberId.startsWith('c_')) fail('NOT_A_CONTROLLER', 'only controllers subscribe to push');
    let subscription;
    try { subscription = checkSubscription(frame.subscription, { hosts: pushHosts }); }
    catch (error) { fail(error.code ?? 'PUSH_ENDPOINT_REJECTED', error.message); }
    sql.subscribe.run(socket.meshId, socket.memberId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, now());
    log({ event: 'push.subscribed', meshId: socket.meshId, controller: socket.memberId, host: new URL(subscription.endpoint).hostname });
    send(socket, { t: 'push.ok' });
  }

  const handlers = {
    put: onPut, roster: onRoster,
    'enroll.offer': onEnrollOffer,
    take: (socket, frame) => {
      // Slot envelopes stay until replaced or expired, so a new device still gets them (§6.4).
      if (sql.slotByEid.get(String(frame.eid), socket.memberId, socket.meshId)) return send(socket, { t: 'taken', eid: frame.eid, removed: false, kept: true });
      const removed = sql.take.run(String(frame.eid), socket.memberId, socket.meshId).changes > 0;
      send(socket, { t: 'taken', eid: frame.eid, removed });
    },
    'push.subscribe': onPushSubscribe,
    'push.unsubscribe': socket => { sql.unsubscribe.run(socket.meshId, socket.memberId); send(socket, { t: 'push.ok' }); },
    'roster.get': (socket, frame) => {
      const from = Number.isSafeInteger(frame.fromVersion) ? frame.fromVersion : 0;
      send(socket, { t: 'roster', chain: sql.chain.all(socket.meshId, from).map(row => JSON.parse(row.signed)) });
    },
    ping: socket => send(socket, { t: 'pong', at: now() }),
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}'); }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server, path: '/v1/link', maxPayload: limits.maxFrameBytes });
  wss.on('connection', (socket, request) => {
    socket.nonce = b64u(randomBytes(32));
    // Behind nginx every client arrives from loopback; the proxy passes the real address.
    socket.address = String(request.headers['x-real-ip'] ?? request.socket.remoteAddress ?? 'unknown');
    socket.authTimer = setTimeout(() => socket.close(4000, 'auth timeout'), limits.authTimeoutMs);
    let queue = Promise.resolve();
    send(socket, { t: 'challenge', nonce: socket.nonce, relayOrigin, protocols: PROTOCOLS, features: relayFeatures });
    socket.on('message', data => {
      // Frames from one connection are handled in order.
      queue = queue.then(async () => {
        let frame;
        try { frame = JSON.parse(data.toString('utf8')); } catch { return socket.close(4002, 'frames must be JSON'); }
        try {
          if (!socket.memberId) {
            if (frame.t === 'genesis') return await onGenesis(socket, frame);
            if (frame.t === 'auth') return await onAuth(socket, frame);
            if (frame.t === 'enroll.wait') return await onEnrollWait(socket, frame);
            if (frame.t === 'enroll.offer') return onEnrollOffer(socket, frame);
            if (frame.t === 'recover.begin') return await onRecoverBegin(socket, frame);
            if (frame.t === 'roster.submit') { preAuthAllowed(socket, 'roster.submit'); return await onRoster(socket, frame, String(frame.meshId ?? '')); }
            if (frame.t === 'ping') return send(socket, { t: 'pong', at: now() });
            fail('AUTH_REQUIRED', 'authenticate first');
          }
          const handler = handlers[frame.t];
          if (!handler) fail('UNKNOWN_FRAME', `unknown frame ${frame.t}`);
          await handler(socket, frame);
        } catch (error) {
          const code = error instanceof ProtocolError ? error.code : 'INTERNAL';
          if (code === 'INTERNAL') log({ event: 'error', message: error.message });
          send(socket, { t: 'error', code, message: error instanceof ProtocolError ? error.message : 'internal relay error', ref: frame?.t });
        }
      });
    });
    socket.on('close', () => {
      clearTimeout(socket.authTimer);
      if (socket.enrollingId && enrolling.get(socket.enrollingId) === socket) enrolling.delete(socket.enrollingId);
      if (!socket.memberId) return;
      const members = peers(socket.meshId);
      if (members.get(socket.memberId) !== socket) return;
      members.delete(socket.memberId);
      broadcast(socket.meshId, peer => peer.dabProtocol >= 2 ? { t: 'presence', online: false, at: now(), ...describe(socket) } : { t: 'presence', id: socket.memberId, online: false, at: now() });
    });
  });
  const sweeper = setInterval(() => { const changes = sql.expire.run(now()).changes + sql.expireSlots.run(now()).changes; if (changes) log({ event: 'expired', count: changes }); }, 60000);
  sweeper.unref();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const address = server.address();
  return {
    url: `ws://${address.address}:${address.port}/v1/link`,
    port: address.port,
    vapidPublicKey: vapid?.publicKey ?? null,
    expireNow: () => sql.expire.run(now()).changes + sql.expireSlots.run(now()).changes,
    async close() {
      clearInterval(sweeper);
      for (const timer of pushTimers.values()) clearTimeout(timer);
      for (const client of wss.clients) client.terminate();
      await new Promise(resolve => wss.close(resolve));
      await new Promise(resolve => server.close(resolve));
      db.close();
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const relay = await startRelay({
    dbPath: env.RELAY_DB ?? 'relay.sqlite', host: env.RELAY_HOST ?? '127.0.0.1', port: Number(env.RELAY_PORT ?? 8787),
    relayOrigin: env.RELAY_ORIGIN, meshCreationToken: env.RELAY_MESH_TOKEN || undefined,
    // RELAY_PUSH=1 turns on Web Push; the VAPID key is created next to the database.
    push: env.RELAY_PUSH === '1' ? { vapidFile: env.RELAY_VAPID_FILE || undefined } : null,
    log: entry => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry })),
  });
  console.log(`relay listening on port ${relay.port}`);
  const stop = async () => { await relay.close(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
