// relay-link: this machine's outbound connection to the public relay
// (docs/multi-node-relay.md §13). It holds the node keys and the roster; the
// local router keeps all message semantics. No local port is opened: the link
// talks to the router over its existing loopback HTTP API.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { PROJECT_ROOT, sourcePath } from '../lib/paths.mjs';
import { readJson, writeJson } from '../lib/json-storage.mjs';
import { b64u, canonical, randomBytes, ProtocolError } from './encoding.mjs';
import { sign, authPayload } from './keys.mjs';
import { sealEnvelope, openEnvelope } from './envelope.mjs';
import { verifyChain, verifyUpdate, checkEnrollment, member, resolveNode } from './roster.mjs';
import { NodeStore } from './node-store.mjs';

// Router failures the link retries later instead of dropping the envelope.
const RETRYABLE_ROUTER = new Set([502, 503, 504]);
const RETRY_PUT = new Set(['MAILBOX_FULL', 'INTERNAL']);

export function routerClient(connectionFile) {
  return async (route, body) => {
    const connection = readJson(connectionFile, null);
    if (!connection?.baseUrl) throw Object.assign(new Error('router is not running'), { status: 503 });
    let response;
    try {
      response = await fetch(connection.baseUrl + route, {
        method: 'POST', headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(30000),
      });
    } catch (error) { throw Object.assign(new Error(`router unreachable: ${error.message}`), { status: 503 }); }
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error ?? `router HTTP ${response.status}`), { status: response.status, code: value.code });
    return value;
  };
}

export function openSocket(url, WebSocketImpl = WebSocket) {
  const socket = new WebSocketImpl(url), frames = [], waiters = [];
  socket.on('message', data => {
    let frame; try { frame = JSON.parse(data.toString()); } catch { return; }
    const index = waiters.findIndex(waiter => waiter.match(frame));
    if (index >= 0) waiters.splice(index, 1)[0].resolve(frame); else frames.push(frame);
    socket.emit('frame');
  });
  const closed = new Promise(resolve => { socket.on('close', code => resolve(code)); socket.on('error', () => {}); });
  return {
    socket, closed,
    send: frame => socket.readyState === 1 && socket.send(JSON.stringify(frame)),
    next(match, timeoutMs) {
      const test = typeof match === 'string' ? frame => frame.t === match : match;
      const index = frames.findIndex(test);
      if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { match: test, resolve };
        waiters.push(waiter);
        const fail = error => { const i = waiters.indexOf(waiter); if (i >= 0) { waiters.splice(i, 1); reject(error); } };
        if (timeoutMs) setTimeout(() => fail(new Error('relay did not answer in time')), timeoutMs).unref?.();
        closed.then(() => fail(new Error('relay connection closed')));
      });
    },
    // Unmatched frames (deliver, roster, presence) are drained by the link loop.
    take: () => frames.shift(),
  };
}

// Payload a phone controller opens: relayOrigin/#enroll=<this>. Never contains private keys.
export const enrollmentLink = (relayOrigin, node, code, relayUrl) =>
  `${relayOrigin}/#enroll=${b64u(new TextEncoder().encode(canonical({ v: 1, relayUrl, nodeId: node.nodeId, name: node.name, signPub: node.signPub, boxPub: node.boxPub, code: b64u(code) })))}`;

// Waits (up to the relay's enrollment timeout) for a controller to send this node its roster.
export async function enroll({ store, WebSocketImpl = WebSocket, onLink = () => {}, timeoutMs = 15 * 60 * 1000 }) {
  const config = store.config();
  if (!config) throw new Error('run relay init first');
  const keys = await store.keys(), code = randomBytes(16);
  const connection = openSocket(config.relayUrl, WebSocketImpl);
  try {
    const challenge = await connection.next('challenge', 15000);
    const ts = Date.now();
    connection.send({ t: 'enroll.wait', nodeId: keys.id, signPub: keys.public.signPub, ts,
      sig: b64u(await sign(keys, authPayload({ relayOrigin: challenge.relayOrigin, nonce: challenge.nonce, meshId: 'enroll', id: keys.id, ts }))) });
    const waiting = await connection.next(frame => frame.t === 'enroll.waiting' || frame.t === 'error', 15000);
    if (waiting.t === 'error') throw new ProtocolError(waiting.code, waiting.message);
    onLink(enrollmentLink(config.relayOrigin, keys.public, code, config.relayUrl));
    const offer = await connection.next('enroll.offer', timeoutMs);
    const { chain, mac } = offer.payload ?? {};
    const verified = await verifyChain(chain);
    await checkEnrollment(verified.roster, { node: keys.public, enrollCode: code, mac });
    store.saveRosters(chain);
    store.writeConfig({ ...config, meshId: verified.meshId });
    store.audit({ event: 'enrolled', meshId: verified.meshId, rosterVersion: verified.roster.version });
    return verified;
  } finally { connection.socket.close(); }
}

export class RelayLink {
  constructor({ store, router, WebSocketImpl = WebSocket, pollMs = 1000, log = () => {} }) {
    Object.assign(this, { store, router, WebSocketImpl, pollMs, log });
    this.online = new Set(); this.connected = false; this.stopped = false; this.retryInbound = new Map();
  }
  async start() {
    this.config = this.store.config();
    if (!this.config?.meshId) throw new Error('this machine has not joined a mesh; run relay enroll');
    this.keys = await this.store.keys();
    const verified = await this.store.verifiedRoster();
    if (!verified || verified.meshId !== this.config.meshId) throw new Error('stored roster chain does not match the configured mesh');
    Object.assign(this, { roster: verified.roster, signCounts: verified.signCounts });
    this.heartbeat = setInterval(() => this.beat(), 10000); this.beat();
    this.loop = this.run();
    return this;
  }
  beat() { try { writeJson(this.store.files.heartbeat, { pid: process.pid, time: Date.now() }); } catch {} }
  async stop() { this.stopped = true; clearInterval(this.heartbeat); this.connection?.socket.close(); await this.loop?.catch(() => {}); }

  async publishStatus(extra = {}) {
    const status = {
      connected: this.connected, meshId: this.config.meshId, rosterVersion: this.roster.version,
      self: { nodeId: this.keys.id, name: this.keys.public.name },
      nodes: this.roster.nodes.map(({ nodeId, name }) => ({ nodeId, name, online: nodeId === this.keys.id ? this.connected : this.online.has(nodeId) })),
      controllers: this.roster.controllers.map(({ controllerId, name }) => ({ controllerId, name, online: this.online.has(controllerId) })),
      at: new Date().toISOString(), ...extra,
    };
    try { writeJson(this.store.files.status, status); } catch {}
    try { await this.router('/v1/relay/status', status); } catch (error) { this.log({ event: 'router.status_failed', error: error.message }); }
  }

  async run() {
    let backoff = 1000;
    while (!this.stopped) {
      try { await this.session(); backoff = 1000; }
      catch (error) { this.log({ event: 'link.error', code: error.code, error: error.message }); }
      this.connected = false; await this.publishStatus();
      if (this.stopped || this.revoked) return;
      await new Promise(resolve => setTimeout(resolve, backoff)); backoff = Math.min(backoff * 2, 30000);
    }
  }

  async session() {
    const connection = this.connection = openSocket(this.config.relayUrl, this.WebSocketImpl);
    const challenge = await connection.next('challenge', 15000);
    const ts = Date.now();
    connection.send({ t: 'auth', meshId: this.config.meshId, id: this.keys.id, ts,
      sig: b64u(await sign(this.keys, authPayload({ relayOrigin: challenge.relayOrigin, nonce: challenge.nonce, meshId: this.config.meshId, id: this.keys.id, ts }))) });
    const ready = await connection.next(frame => frame.t === 'ready' || frame.t === 'error', 15000);
    if (ready.t === 'error') throw new ProtocolError(ready.code, ready.message);
    this.connected = true; this.online = new Set(ready.online);
    if (ready.rosterVersion > this.roster.version) connection.send({ t: 'roster.get', fromVersion: this.roster.version });
    await this.publishStatus();
    this.log({ event: 'link.ready', pending: ready.pending });
    let closed = false; connection.closed.then(() => { closed = true; });
    while (!closed && !this.stopped) {
      let frame;
      while ((frame = connection.take())) await this.handle(frame);
      await this.retryPending();
      await this.pump();
      let wake, timer;
      await Promise.race([connection.closed, new Promise(resolve => { wake = resolve; connection.socket.once('frame', wake); timer = setTimeout(resolve, this.pollMs); })]);
      clearTimeout(timer); connection.socket.off('frame', wake);
    }
  }

  async handle(frame) {
    if (frame.t === 'deliver') return this.deliver(frame.env);
    if (frame.t === 'presence') { if (frame.online) this.online.add(frame.id); else this.online.delete(frame.id); return this.publishStatus(); }
    if (frame.t === 'roster') return this.applyRoster(frame.chain);
    if (frame.t === 'error') this.log({ event: 'relay.error', code: frame.code, ref: frame.ref });
  }

  async applyRoster(chain) {
    let roster = this.roster, accepted = [];
    for (const signed of chain ?? []) {
      if (signed.roster.version <= roster.version) continue;
      if (signed.roster.version !== roster.version + 1) { this.connection.send({ t: 'roster.get', fromVersion: roster.version }); break; }
      try { roster = await verifyUpdate(roster, signed, { meshId: this.config.meshId, signCounts: this.signCounts }); accepted.push(signed); }
      catch (error) { this.store.audit({ event: 'roster.rejected', version: signed.roster.version, code: error.code }); break; }
    }
    if (!accepted.length) return;
    this.store.saveRosters(accepted); this.roster = roster;
    this.store.audit({ event: 'roster.updated', version: roster.version });
    if (!member(roster, this.keys.id)) {
      this.revoked = true; this.store.audit({ event: 'revoked' });
      await this.publishStatus({ revoked: true }); this.connection.socket.close(); return;
    }
    await this.publishStatus();
  }

  async deliver(env) {
    const sender = member(this.roster, env.from);
    if (!sender) {
      // Possibly a member added after our roster: fetch the chain and wait for redelivery.
      this.connection.send({ t: 'roster.get', fromVersion: this.roster.version });
      this.store.audit({ event: 'envelope.unknown_sender', eid: env.eid, from: env.from });
      return;
    }
    let inner;
    try { inner = await openEnvelope(env, { recipient: this.keys, senderEntry: sender }); }
    catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      this.store.audit({ event: 'envelope.dropped', eid: env.eid, from: env.from, code: error.code });
      return this.connection.send({ t: 'take', eid: env.eid });
    }
    await this.forward(env, inner);
  }

  async forward(env, inner) {
    try {
      await this.router('/v1/relay/inbound', { from: env.from, fromName: (member(this.roster, env.from) ?? {}).name ?? null, eid: env.eid, expiresAt: env.expiresAt, inner });
      this.retryInbound.delete(env.eid);
      this.connection.send({ t: 'take', eid: env.eid });
    } catch (error) {
      if (RETRYABLE_ROUTER.has(error.status) || error.status === undefined) { this.retryInbound.set(env.eid, { env, inner }); return; }
      // The router refused the content permanently; the sender learns through a receipt when the router can send one.
      this.store.audit({ event: 'envelope.refused', eid: env.eid, from: env.from, code: error.code, status: error.status });
      this.connection.send({ t: 'take', eid: env.eid });
    }
  }
  async retryPending() { for (const { env, inner } of [...this.retryInbound.values()]) await this.forward(env, inner); }

  async pump() {
    let pending;
    try { pending = await this.router('/v1/relay/pending', { limit: 20 }); }
    catch (error) { if (!RETRYABLE_ROUTER.has(error.status)) this.log({ event: 'router.pending_failed', error: error.message }); return; }
    for (const item of pending.items ?? []) {
      if (this.stopped || !this.connected) return;
      let env = item.env;
      if (!env) {
        const recipient = member(this.roster, item.to) ?? resolveNode(this.roster, item.to);
        if (!recipient) { await this.router('/v1/relay/outbound', { id: item.id, status: 'failed', code: 'UNKNOWN_NODE', message: `${item.to} is not in the roster` }); continue; }
        const ttlMs = Math.max(60000, Math.min(this.roster.policy.envelopeTtlMs, (item.expiresAt ?? Date.now() + 3600000) - Date.now() + 5 * 60000));
        env = await sealEnvelope({ meshId: this.config.meshId, sender: this.keys, recipient, inner: item.inner, ttlMs });
        // The router keeps the sealed copy so a retry after a crash resends the same eid.
        await this.router('/v1/relay/outbound', { id: item.id, status: 'sealed', env });
      }
      this.connection.send({ t: 'put', env });
      let answer;
      try { answer = await this.connection.next(frame => (frame.t === 'stored' || frame.t === 'rejected') && frame.eid === env.eid, 15000); }
      catch { return; }
      if (answer.t === 'stored') await this.router('/v1/relay/outbound', { id: item.id, status: 'relayed', eid: env.eid });
      else if (!RETRY_PUT.has(answer.code)) await this.router('/v1/relay/outbound', { id: item.id, status: 'failed', eid: env.eid, code: answer.code, message: answer.message });
      else return;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const store = new NodeStore(sourcePath(PROJECT_ROOT, 'runtime/relay'));
  const log = entry => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));
  const link = await new RelayLink({ store, router: routerClient(sourcePath(PROJECT_ROOT, 'runtime/router/connection.json')), log }).start();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void link.stop().then(() => process.exit(0)));
}
