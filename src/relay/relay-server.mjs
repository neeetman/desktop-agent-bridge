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

export const RELAY_LIMITS = Object.freeze({ ...LIMITS, mailboxBytes: 64 * 1024 * 1024, mailboxCount: 10000, authTimeoutMs: 10000, enrollTimeoutMs: 15 * 60 * 1000, maxFrameBytes: 1024 * 1024 });

export { authPayload };

function openDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS rosters (mesh_id TEXT NOT NULL, version INTEGER NOT NULL, signed TEXT NOT NULL, PRIMARY KEY (mesh_id, version));
    CREATE TABLE IF NOT EXISTS envelopes (eid TEXT PRIMARY KEY, mesh_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, size INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS envelopes_mailbox ON envelopes (mesh_id, recipient, created_at);`);
  return db;
}

export async function startRelay({
  dbPath = ':memory:', host = '127.0.0.1', port = 0, relayOrigin, meshCreationToken,
  limits: overrides = {}, now = () => Date.now(), log = () => {},
} = {}) {
  if (!relayOrigin) throw new Error('relayOrigin is required (the public https origin clients sign into)');
  const limits = { ...RELAY_LIMITS, ...overrides };
  const db = openDatabase(dbPath);
  const sql = {
    chain: db.prepare('SELECT signed FROM rosters WHERE mesh_id = ? AND version > ? ORDER BY version'),
    meshes: db.prepare('SELECT DISTINCT mesh_id FROM rosters'),
    addRoster: db.prepare('INSERT INTO rosters (mesh_id, version, signed) VALUES (?, ?, ?)'),
    put: db.prepare('INSERT OR IGNORE INTO envelopes (eid, mesh_id, sender, recipient, created_at, expires_at, size, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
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
  const broadcast = (meshId, frame, except) => { for (const [id, socket] of peers(meshId)) if (id !== except) send(socket, frame); };

  function deliverPending(socket) {
    for (const row of sql.pending.all(socket.meshId, socket.memberId, now())) send(socket, { t: 'deliver', env: JSON.parse(row.body) });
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
    const previous = peers(frame.meshId).get(frame.id);
    if (previous && previous !== socket) { previous.replaced = true; previous.close(4001, 'replaced by a newer connection'); }
    peers(frame.meshId).set(frame.id, socket);
    const { count } = sql.usage.get(frame.meshId, frame.id);
    send(socket, { t: 'ready', rosterVersion: mesh.roster.version, pending: count, online: [...peers(frame.meshId).keys()].filter(id => id !== frame.id) });
    broadcast(frame.meshId, { t: 'presence', id: frame.id, online: true, at: now() }, frame.id);
    log({ event: 'auth', meshId: frame.meshId, id: frame.id });
    deliverPending(socket);
  }

  async function onPut(socket, frame) {
    const env = frame.env, mesh = meshes.get(socket.meshId);
    const eid = isObject(env) && typeof env.eid === 'string' ? env.eid : undefined;
    try {
      checkOuter(env, { now: now(), limits });
      if (env.meshId !== socket.meshId) fail('WRONG_MESH', 'envelope belongs to another mesh');
      if (env.from !== socket.memberId) fail('WRONG_SENDER', 'envelope.from must be the authenticated member');
      if (!member(mesh.roster, env.to)) fail('UNKNOWN_RECIPIENT', 'recipient is not an active member');
      await verifyOuter(env, member(mesh.roster, env.from));
      const body = JSON.stringify(env), size = envelopeSize(env);
      const existing = sql.get.get(env.eid);
      if (existing) {
        if (existing.body !== body) fail('DUPLICATE_EID', 'eid was already used for different content');
        return send(socket, { t: 'stored', eid });
      }
      const usage = sql.usage.get(socket.meshId, env.to);
      if (usage.count + 1 > limits.mailboxCount || usage.bytes + size > limits.mailboxBytes) fail('MAILBOX_FULL', 'recipient mailbox is full');
      sql.put.run(env.eid, socket.meshId, env.from, env.to, env.createdAt, env.expiresAt, size, body);
      log({ event: 'stored', meshId: socket.meshId, eid, from: env.from, to: env.to, size });
      send(socket, { t: 'stored', eid });
      const recipient = peers(socket.meshId).get(env.to);
      if (recipient) send(recipient, { t: 'deliver', env });
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      log({ event: 'rejected', meshId: socket.meshId, eid, code: error.code });
      send(socket, { t: 'rejected', eid, code: error.code, message: error.message });
    }
  }

  async function onRoster(socket, frame) {
    const mesh = meshes.get(socket.meshId);
    if (!Array.isArray(frame.chain) || !frame.chain.length) fail('BAD_ROSTER', 'chain must list roster updates');
    const signCounts = { ...mesh.signCounts }, accepted = [];
    let roster = mesh.roster;
    for (const signed of frame.chain) {
      if (signed?.roster?.version <= roster.version) continue;
      roster = await verifyUpdate(roster, signed, { meshId: socket.meshId, signCounts });
      accepted.push(signed);
    }
    if (accepted.length) {
      db.exec('BEGIN');
      try { for (const signed of accepted) sql.addRoster.run(socket.meshId, signed.roster.version, JSON.stringify(signed)); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
      const revoked = roster.revoked.filter(entry => !isRevoked(mesh.roster, entry.id)).map(entry => entry.id);
      Object.assign(mesh, { roster, signCounts });
      for (const id of revoked) {
        sql.dropMailbox.run(socket.meshId, id, id);
        const target = peers(socket.meshId).get(id);
        if (target) target.close(4003, 'revoked');
      }
      log({ event: 'roster', meshId: socket.meshId, version: roster.version, revoked });
      broadcast(socket.meshId, { t: 'roster', chain: accepted });
    }
    send(socket, { t: 'roster.ok', version: roster.version });
  }

  const handlers = {
    put: onPut, roster: onRoster,
    'enroll.offer': onEnrollOffer,
    take: (socket, frame) => {
      const removed = sql.take.run(String(frame.eid), socket.memberId, socket.meshId).changes > 0;
      send(socket, { t: 'taken', eid: frame.eid, removed });
    },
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
  wss.on('connection', socket => {
    socket.nonce = b64u(randomBytes(32));
    socket.authTimer = setTimeout(() => socket.close(4000, 'auth timeout'), limits.authTimeoutMs);
    let queue = Promise.resolve();
    send(socket, { t: 'challenge', nonce: socket.nonce, relayOrigin });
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
      broadcast(socket.meshId, { t: 'presence', id: socket.memberId, online: false, at: now() });
    });
  });
  const sweeper = setInterval(() => { const { changes } = sql.expire.run(now()); if (changes) log({ event: 'expired', count: changes }); }, 60000);
  sweeper.unref();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const address = server.address();
  return {
    url: `ws://${address.address}:${address.port}/v1/link`,
    port: address.port,
    expireNow: () => sql.expire.run(now()).changes,
    async close() {
      clearInterval(sweeper);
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
    log: entry => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry })),
  });
  console.log(`relay listening on port ${relay.port}`);
  const stop = async () => { await relay.close(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
