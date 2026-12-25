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
import { b64u, canonical, randomBytes, sha256B64u, ProtocolError } from './encoding.mjs';
import { sign, authPayload } from './keys.mjs';
import { sealEnvelope, openEnvelope } from './envelope.mjs';
import { verifyChain, verifyUpdate, checkEnrollment, member, resolveNode, addedAt } from './roster.mjs';
import { verifyCommand } from './commands.mjs';
import { NODE_FEATURES } from './rpc.mjs';
import { NodeStore } from './node-store.mjs';
import { openSocket as openRelaySocket } from './socket.mjs';
import { enrollmentLink } from './enroll-link.mjs';

// Router failures the link retries later instead of dropping the envelope.
const RETRYABLE_ROUTER = new Set([502, 503, 504]);
const RETRY_PUT = new Set(['MAILBOX_FULL', 'INTERNAL']);
// §6.4 / §12: how often the state slot is refreshed, and how often an open alert is repeated.
// countsMs: a change in queue counts alone (ordinary local traffic) waits this long; anything else goes out at the next check.
export const SLOT_POLICY = Object.freeze({ checkMs: 30000, countsMs: 10 * 60 * 1000, refreshMs: 12 * 3600 * 1000, ttlMs: 7 * 24 * 3600 * 1000, alertRepeatMs: 6 * 3600 * 1000, alertTtlMs: 24 * 3600 * 1000 });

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

// Node default: the ws package. The browser controller passes its own WebSocket.
export const openSocket = (url, WebSocketImpl = WebSocket) => openRelaySocket(url, WebSocketImpl);
export { enrollmentLink };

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
  constructor({ store, router, WebSocketImpl = WebSocket, pollMs = 1000, log = () => {}, slotPolicy = SLOT_POLICY, now = () => Date.now() }) {
    Object.assign(this, { store, router, WebSocketImpl, pollMs, log, slotPolicy, now });
    // online: member id -> {protocol, features} as the relay announced it.
    this.online = new Map(); this.connected = false; this.stopped = false; this.retryInbound = new Map();
    this.relayProtocol = 1; this.lastSlotCheck = 0;
    this.files = { commands: path.join(store.directory ?? path.dirname(store.files.config), 'command-state.json'), slots: path.join(store.directory ?? path.dirname(store.files.config), 'slots.json') };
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
      // The roster names this machine; identity.json keeps the name it was created with.
      self: { nodeId: this.keys.id, name: member(this.roster, this.keys.id)?.name ?? this.keys.public.name },
      nodes: this.roster.nodes.map(({ nodeId, name }) => ({ nodeId, name, online: nodeId === this.keys.id ? this.connected : this.online.has(nodeId),
        ...(this.online.has(nodeId) ? { protocol: this.online.get(nodeId).protocol, features: this.online.get(nodeId).features } : {}) })),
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
    // §6.1.1: a protocol 2 relay lists protocols in its challenge; older relays get the original auth.
    const v2 = Array.isArray(challenge.protocols) && challenge.protocols.includes(2);
    connection.send({ t: 'auth', meshId: this.config.meshId, id: this.keys.id, ts, ...(v2 ? { protocol: 2, features: [...NODE_FEATURES] } : {}),
      sig: b64u(await sign(this.keys, authPayload({ relayOrigin: challenge.relayOrigin, nonce: challenge.nonce, meshId: this.config.meshId, id: this.keys.id, ts }))) });
    const ready = await connection.next(frame => frame.t === 'ready' || frame.t === 'error', 15000);
    if (ready.t === 'error') throw new ProtocolError(ready.code, ready.message);
    this.relayProtocol = ready.protocol === 2 ? 2 : 1; this.lastSlotCheck = 0;
    this.connected = true;
    this.online = new Map((ready.online ?? []).map(entry => typeof entry === 'string' ? [entry, { protocol: 1, features: [] }] : [entry.id, { protocol: entry.protocol ?? 1, features: entry.features ?? [] }]));
    if (ready.rosterVersion > this.roster.version) connection.send({ t: 'roster.get', fromVersion: this.roster.version });
    await this.publishStatus();
    this.log({ event: 'link.ready', pending: ready.pending });
    let closed = false; connection.closed.then(() => { closed = true; });
    while (!closed && !this.stopped) {
      let frame;
      while ((frame = connection.take())) await this.handle(frame);
      await this.retryPending();
      await this.pump();
      await this.publishState();
      let unsubscribe, timer;
      await Promise.race([connection.closed, new Promise(resolve => { unsubscribe = connection.onFrame(resolve); timer = setTimeout(resolve, this.pollMs); })]);
      clearTimeout(timer); unsubscribe();
    }
  }

  async handle(frame) {
    if (frame.t === 'deliver') return this.deliver(frame.env);
    if (frame.t === 'presence') {
      if (frame.online) this.online.set(frame.id, { protocol: frame.protocol ?? 1, features: frame.features ?? [] }); else this.online.delete(frame.id);
      return this.publishStatus();
    }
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
    let verified = false;
    if (env.from.startsWith('c_') && inner?.kind === 'request' && inner.method === 'command') {
      const result = await this.checkCommand(env, inner);
      if (result === 'refused') return this.connection.send({ t: 'take', eid: env.eid });
      verified = result === 'verified';
    }
    await this.forward(env, inner, verified);
  }

  // §11.3: the passkey check happens here, where the roster and its sign counters live.
  // A replayed approval is passed on unverified, so the router answers from its record.
  async checkCommand(env, inner) {
    const state = readJson(this.files.commands, null) ?? { nonces: {}, signCounts: {} };
    const now = this.now();
    for (const [nonce, until] of Object.entries(state.nonces)) if (until + 5 * 60000 < now) delete state.nonces[nonce];
    const chain = this.store.chain();
    try {
      if (inner.from?.controller !== env.from) throw new ProtocolError('SENDER_MISMATCH', 'command sender does not match the envelope');
      await verifyCommand(inner.params?.command, { roster: this.roster, meshId: this.config.meshId, nodeId: this.keys.id, now,
        state: { seen: nonce => Boolean(state.nonces[nonce]), remember: (nonce, until) => { state.nonces[nonce] = until; }, signCounts: state.signCounts, addedAt: id => addedAt(chain, id) } });
      writeJson(this.files.commands, state);
      return 'verified';
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      if (error.code === 'REPLAYED') return 'replayed';
      this.store.audit({ event: 'command.refused', eid: env.eid, from: env.from, code: error.code, action: inner.params?.command?.action ?? null });
      await this.answer(env.from, inner, { code: error.code, message: error.message });
      return 'refused';
    }
  }

  // Answers a controller request without the router (the request never reached it).
  async answer(to, request, error) {
    const recipient = member(this.roster, to);
    if (!recipient || typeof request?.id !== 'string') return;
    const response = { kind: 'response', id: crypto.randomUUID(), from: { node: this.keys.id }, ref: request.id, outcome: 'error', error };
    await this.putDirect(await sealEnvelope({ meshId: this.config.meshId, sender: this.keys, recipient, inner: response, ttlMs: 3600000 }));
  }

  async putDirect(env) {
    this.connection.send({ t: 'put', env });
    try { return await this.connection.next(frame => (frame.t === 'stored' || frame.t === 'rejected') && frame.eid === env.eid, 15000); }
    catch { return null; }
  }

  async forward(env, inner, verified = false) {
    try {
      const result = await this.router('/v1/relay/inbound', { from: env.from, fromName: (member(this.roster, env.from) ?? {}).name ?? null, eid: env.eid, expiresAt: env.expiresAt, inner, ...(verified ? { verified: true } : {}) });
      this.retryInbound.delete(env.eid);
      this.connection.send({ t: 'take', eid: env.eid });
      // link.resume: reconnect so the relay redelivers what was held back while paused.
      if (result?.reconnect) { this.log({ event: 'link.resumed' }); this.connection.socket.close(); }
    } catch (error) {
      // Paused by a controller: leave the envelope at the relay; it comes back after link.resume.
      if (error.status === 423) { this.retryInbound.delete(env.eid); return; }
      if (RETRYABLE_ROUTER.has(error.status) || error.status === undefined) {
        if (!this.retryInbound.has(env.eid)) this.log({ event: 'inbound.deferred', eid: env.eid, kind: inner?.kind, error: error.message });
        this.retryInbound.set(env.eid, { env, inner, verified }); return;
      }
      // The router refused the content permanently; the sender learns through a receipt when the router can send one.
      this.store.audit({ event: 'envelope.refused', eid: env.eid, from: env.from, code: error.code, status: error.status });
      this.connection.send({ t: 'take', eid: env.eid });
    }
  }
  async retryPending() { for (const { env, inner, verified } of [...this.retryInbound.values()]) await this.forward(env, inner, verified); }

  // §6.4 and §12.2: one state slot per controller, refreshed on change or every refreshMs;
  // alerts for what needs a person, repeated every alertRepeatMs while open.
  async publishState() {
    if (this.relayProtocol < 2 || !this.roster.controllers.length) return;
    const now = this.now();
    if (now - this.lastSlotCheck < this.slotPolicy.checkMs) return;
    this.lastSlotCheck = now;
    const record = readJson(this.files.slots, null) ?? { controllers: {} };
    for (const controller of this.roster.controllers) {
      if (!this.connected || this.stopped) break;
      // §11.5: the router trims the state to this controller's access level on this machine.
      let state;
      try { ({ state } = await this.router('/v1/relay/state', { controller: controller.controllerId })); }
      catch (error) { if (!RETRYABLE_ROUTER.has(error.status)) this.log({ event: 'router.state_failed', error: error.message }); return; }
      const hash = await sha256B64u(state), alerts = alertsFrom(state);
      const { queue: { counts, ...queue } = {}, relay: { pendingOut, ...relay } = {}, ...rest } = state;
      const keyHash = await sha256B64u({ ...rest, queue, relay });
      const mine = record.controllers[controller.controllerId] ??= { seq: 0, hash: null, publishedAt: 0, alerts: {} };
      const due = mine.keyHash !== keyHash || now - mine.publishedAt >= this.slotPolicy.refreshMs ||
        (mine.hash !== hash && now - mine.publishedAt >= (this.slotPolicy.countsMs ?? 0));
      if (due) {
        // seq never goes backwards, even when slots.json is lost: it is at least the clock.
        const seq = Math.max(mine.seq + 1, now);
        mine.seq = seq; writeJson(this.files.slots, record);
        const env = await sealEnvelope({ meshId: this.config.meshId, sender: this.keys, recipient: controller, ttlMs: this.slotPolicy.ttlMs, slot: 'state', seq,
          inner: { kind: 'state', id: crypto.randomUUID(), from: { node: this.keys.id }, at: new Date(now).toISOString(), body: state } });
        const answer = await this.putDirect(env);
        if (answer?.t === 'stored') Object.assign(mine, { hash, keyHash, publishedAt: now });
        else this.log({ event: 'slot.failed', controller: controller.controllerId, code: answer?.code ?? 'TIMEOUT' });
      }
      for (const [alertId, alert] of Object.entries(alerts)) {
        if (mine.alerts[alertId] && now - mine.alerts[alertId] < this.slotPolicy.alertRepeatMs) continue;
        if (await this.sendAlert(controller, { alertId, status: 'open', ...alert }, now)) mine.alerts[alertId] = now;
      }
      for (const alertId of Object.keys(mine.alerts)) {
        if (alerts[alertId]) continue;
        if (await this.sendAlert(controller, { alertId, status: 'resolved' }, now)) delete mine.alerts[alertId];
      }
      writeJson(this.files.slots, record);
    }
  }

  async sendAlert(controller, alert, now) {
    const env = await sealEnvelope({ meshId: this.config.meshId, sender: this.keys, recipient: controller, ttlMs: this.slotPolicy.alertTtlMs, notify: alert.status === 'open',
      inner: { kind: 'alert', id: crypto.randomUUID(), from: { node: this.keys.id }, at: new Date(now).toISOString(), ...alert } });
    return (await this.putDirect(env))?.t === 'stored';
  }

  // A router that is slow or restarting is no reason to drop the relay connection: what was not
  // recorded is still pending there and goes out again under the same envelope.
  async pump() {
    try { await this.pumpItems(); }
    catch (error) {
      if (!RETRYABLE_ROUTER.has(error.status)) throw error;
      this.log({ event: 'router.outbound_failed', error: error.message });
    }
  }

  async pumpItems() {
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

// §12.2: what in the state slot needs a person. Keys are stable across refreshes.
export function alertsFrom(state) {
  const alerts = {};
  for (const decision of state.decisions ?? []) alerts[`decision:${decision.id}`] = { category: 'decision', ref: decision.id, ...(decision.question ? { summary: decision.question.slice(0, 120) } : {}) };
  for (const task of state.tasks ?? []) alerts[`task:${task.id}`] = { category: 'task', ref: task.id };
  for (const row of state.waiting ?? []) alerts[`waiting:${row.app}:${row.threadId}`] = { category: 'waiting', ref: row.threadId,
    ...(row.question || row.title ? { summary: String(row.question ?? row.title).slice(0, 120) } : {}) };
  for (const row of state.queue?.attention ?? []) alerts[`message:${row.id}`] = { category: row.stage === 'unknown' ? 'unknown' : 'failed', ref: row.id };
  for (const [app, health] of Object.entries(state.health?.apps ?? {})) if (health.ok === false) alerts[`node:${app}`] = { category: 'node', ref: app, ...(health.code ? { summary: health.code } : {}) };
  return alerts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const store = new NodeStore(sourcePath(PROJECT_ROOT, 'runtime/relay'));
  const log = entry => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));
  const link = await new RelayLink({ store, router: routerClient(sourcePath(PROJECT_ROOT, 'runtime/router/connection.json')), log }).start();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void link.stop().then(() => process.exit(0)));
}
