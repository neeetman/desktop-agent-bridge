// The phone controller's core (docs/multi-node-relay.md §5, §6.4, §8.5, §11, §12):
// device keys, the passkey-signed roster, the state view, requests, commands, push
// subscription and recovery. No Node APIs: the PWA imports this file as it is.
// The UI (P2b) calls these methods; every passkey prompt comes from a user gesture.
import { b64u, fromB64u, randomBytes, ProtocolError, fail } from '../relay/encoding.mjs';
import { generateControllerDevice, sign, authPayload, validateNode } from '../relay/keys.mjs';
import { sealEnvelope, openEnvelope } from '../relay/envelope.mjs';
import { DEFAULT_POLICY, rosterChallenge, verifyChain, verifyUpdate, meshIdOf, enrollmentMac, draftNext, member } from '../relay/roster.mjs';
import { commandChallenge } from '../relay/commands.mjs';
import { makeRequest, checkResponse, recoverChallenge, CONTROLLER_FEATURES } from '../relay/rpc.mjs';
import { openSocket } from '../relay/socket.mjs';
import { parseEnrollLink } from '../relay/enroll-link.mjs';

const LOOP_FRAMES = new Set(['deliver', 'roster', 'presence', 'taken', 'pong']);
const LOOP_ERRORS = new Set(['take', 'roster.get', 'ping']);
const uuid = () => globalThis.crypto.randomUUID();

async function handshake(connection, { meshId, keys }) {
  const challenge = await connection.next('challenge', 15000);
  const ts = Date.now();
  connection.send({ t: 'auth', meshId, id: keys.id, ts, protocol: 2, features: [...CONTROLLER_FEATURES],
    sig: b64u(await sign(keys, authPayload({ relayOrigin: challenge.relayOrigin, nonce: challenge.nonce, meshId, id: keys.id, ts }))) });
  const ready = await connection.next(frame => frame.t === 'ready' || frame.t === 'error', 15000);
  if (ready.t === 'error') throw new ProtocolError(ready.code, ready.message);
  return ready;
}
// Waits for an answer to `kind`: the expected frame or the relay's error for that frame.
const answerTo = (connection, kind, expected, timeoutMs = 15000) =>
  connection.next(frame => frame.t === expected || (frame.t === 'error' && frame.ref === kind), timeoutMs).then(frame => {
    if (frame.t === 'error') throw new ProtocolError(frame.code, frame.message);
    return frame;
  });

export class Controller {
  // authenticator: {register({userName}) -> passkey entry, assert(challenge, {credentialId}) -> assertion}
  constructor({ store, authenticator, WebSocketImpl = globalThis.WebSocket, onEvent = () => {}, now = () => Date.now() }) {
    Object.assign(this, { store, authenticator, WebSocketImpl, onEvent, now });
    this.waiters = new Map(); this.online = new Map(); this.connection = null;
  }

  // First run: device keys that never leave this browser, then one passkey (Face ID).
  static async setup({ store, authenticator, name, relayUrl, relayOrigin, ...options }) {
    if (await store.get('profile')) throw new Error('this device already has a controller');
    const origin = new URL(relayOrigin).origin;
    const device = await generateControllerDevice(name);
    const passkey = await authenticator.register({ userName: name });
    await store.set('device', { signKey: device.signKey, boxKey: device.boxKey });
    await store.set('profile', { version: 1, relayUrl, relayOrigin: origin, public: { ...device.public, passkey } });
    await store.set('chain', []);
    return new Controller({ store, authenticator, ...options }).load();
  }

  async load() {
    this.profile = await this.store.get('profile');
    if (!this.profile) throw new Error('no controller on this device; run setup or recover');
    const device = await this.store.get('device');
    this.keys = { id: this.profile.public.controllerId, kind: 'controller', public: this.profile.public, signKey: device.signKey, boxKey: device.boxKey };
    this.chain = await this.store.get('chain') ?? [];
    this.view = await this.store.get('view') ?? { nodes: {}, alerts: {} };
    if (this.chain.length) ({ meshId: this.meshId, roster: this.roster } = await verifyChain(this.chain));
    return this;
  }
  get entry() { return this.profile.public; }

  async signRoster(roster, signerId = this.entry.controllerId) {
    const webauthn = await this.authenticator.assert(await rosterChallenge(roster), { credentialId: this.entry.passkey.credentialId });
    return { roster, sig: { controllerId: signerId, webauthn } };
  }
  async saveChain(chain) {
    const { meshId, roster } = await verifyChain(chain);
    await this.store.set('chain', chain);
    Object.assign(this, { chain, meshId, roster });
  }

  async nodesFrom(links) {
    const payloads = links.map(parseEnrollLink);
    for (const payload of payloads) await validateNode({ nodeId: payload.nodeId, name: payload.name, signPub: payload.signPub, boxPub: payload.boxPub });
    return payloads;
  }
  async offer(connection, chain, payloads) {
    const latest = chain.at(-1).roster, sent = [];
    for (const payload of payloads) {
      connection.send({ t: 'enroll.offer', nodeId: payload.nodeId, payload: { chain, mac: await enrollmentMac(fromB64u(payload.code, 'code'), latest) } });
      await answerTo(connection, 'enroll.offer', 'enroll.sent'); sent.push(payload.name);
    }
    return sent;
  }

  // §5.2: one passkey signature makes the mesh; the relay needs its operator token for it.
  async createMesh({ token, links }) {
    if (this.chain.length) throw new Error('this controller already manages a mesh');
    const payloads = await this.nodesFrom(links);
    const roster = { type: 'dab.roster/1', meshId: null, version: 1, prev: null, issuedAt: new Date(this.now()).toISOString(),
      nodes: payloads.map(({ nodeId, name, signPub, boxPub }) => ({ nodeId, name, signPub, boxPub })), controllers: [this.entry], revoked: [], policy: { ...DEFAULT_POLICY } };
    const signed = await this.signRoster(roster);
    const connection = openSocket(this.profile.relayUrl, this.WebSocketImpl);
    try {
      await connection.next('challenge', 15000);
      connection.send({ t: 'genesis', token, signed });
      await answerTo(connection, 'genesis', 'mesh');
      await this.saveChain([signed]);
      return { meshId: await meshIdOf(roster), version: 1, enrolled: await this.offer(connection, [signed], payloads) };
    } finally { connection.close(); }
  }

  // Every roster change: draft, one passkey signature, send, then keep the chain.
  async update(change) {
    if (!this.chain.length) throw new Error('no mesh yet');
    const next = await draftNext(this.roster, this.meshId, new Date(this.now()).toISOString());
    const payloads = await change(next);
    const signed = await this.signRoster(next);
    const connection = await this.openSession();
    try {
      connection.send({ t: 'roster', chain: [signed] });
      await answerTo(connection, 'roster', 'roster.ok');
      // The relay also broadcasts the update; the read loop may have kept it already.
      if (this.roster.version < next.version) await this.saveChain([...this.chain, signed]);
      const chain = this.chain;
      return { meshId: this.meshId, version: next.version, enrolled: payloads?.length ? await this.offer(connection, chain, payloads) : [] };
    } finally { if (connection !== this.connection) connection.close(); }
  }
  addNodes({ links }) {
    return this.update(async next => {
      const payloads = await this.nodesFrom(links);
      for (const payload of payloads) {
        const existing = next.nodes.find(node => node.nodeId === payload.nodeId || node.name === payload.name);
        if (existing && existing.nodeId !== payload.nodeId) throw new Error(`a different machine already uses the name ${payload.name}`);
        if (next.revoked.some(entry => entry.id === payload.nodeId)) throw new Error(`${payload.name} was revoked; create a new identity on that machine`);
        if (!existing) next.nodes.push({ nodeId: payload.nodeId, name: payload.name, signPub: payload.signPub, boxPub: payload.boxPub });
      }
      return payloads;
    });
  }
  revoke({ names, reason = 'revoked by owner' }) {
    return this.update(async next => {
      for (const name of names) {
        const target = next.nodes.find(node => node.name === name || node.nodeId === name) ?? next.controllers.find(c => c.name === name || c.controllerId === name);
        if (!target) throw new Error(`${name} is not in the roster`);
        const id = target.nodeId ?? target.controllerId;
        next.nodes = next.nodes.filter(node => node.nodeId !== id);
        next.controllers = next.controllers.filter(c => c.controllerId !== id);
        next.revoked.push({ id, at: new Date(this.now()).toISOString(), reason });
      }
      return [];
    });
  }
  // A second controller (a backup device) that this one signs into the roster.
  addController(entry) {
    return this.update(async next => {
      if (next.controllers.some(c => c.controllerId === entry.controllerId || c.name === entry.name)) throw new Error(`${entry.name} is already a controller`);
      next.controllers.push(entry); return [];
    });
  }

  // ---- the live connection ----
  async openSession() {
    if (this.connection) return this.connection;
    const connection = openSocket(this.profile.relayUrl, this.WebSocketImpl);
    await handshake(connection, { meshId: this.meshId, keys: this.keys });
    return connection;
  }
  async connect() {
    if (!this.meshId) throw new Error('no mesh yet');
    const connection = openSocket(this.profile.relayUrl, this.WebSocketImpl);
    const ready = await handshake(connection, { meshId: this.meshId, keys: this.keys });
    this.connection = connection; this.ready = ready;
    this.vapidPublicKey = ready.push?.vapidPublicKey ?? null;
    this.online = new Map((ready.online ?? []).map(entry => [entry.id, entry]));
    if (ready.rosterVersion > this.roster.version) connection.send({ t: 'roster.get', fromVersion: this.roster.version });
    connection.closed.then(() => { if (this.connection === connection) this.connection = null; this.onEvent({ type: 'disconnected' }); });
    this.loop = this.readLoop(connection);
    return ready;
  }
  close() { this.connection?.close(); }

  async readLoop(connection) {
    let open = true; connection.closed.then(() => { open = false; });
    while (open) {
      let frame;
      try { frame = await connection.next(f => LOOP_FRAMES.has(f.t) || (f.t === 'error' && LOOP_ERRORS.has(f.ref))); } catch { return; }
      try {
        if (frame.t === 'deliver') await this.onDeliver(frame.env);
        else if (frame.t === 'roster') await this.onRoster(frame.chain);
        else if (frame.t === 'presence') {
          if (frame.online) this.online.set(frame.id, frame); else this.online.delete(frame.id);
          this.onEvent({ type: 'presence', id: frame.id, online: frame.online });
        } else if (frame.t === 'error') this.onEvent({ type: 'relay.error', code: frame.code, ref: frame.ref });
      } catch (error) { this.onEvent({ type: 'error', error }); }
    }
  }

  async onRoster(chain) {
    let roster = this.roster; const accepted = [];
    for (const signed of chain ?? []) {
      if (signed.roster.version <= roster.version) continue;
      roster = await verifyUpdate(roster, signed, { meshId: this.meshId, signCounts: {} });
      accepted.push(signed);
    }
    if (!accepted.length) return;
    await this.saveChain([...this.chain, ...accepted]);
    if (!member(this.roster, this.keys.id)) { this.onEvent({ type: 'revoked' }); this.close(); return; }
    this.onEvent({ type: 'roster', version: this.roster.version });
  }

  // State and alerts are kept before the envelope is taken, so a crash loses nothing.
  async onDeliver(env) {
    const sender = member(this.roster, env.from);
    if (!sender) { this.connection?.send({ t: 'roster.get', fromVersion: this.roster.version }); return; }
    let inner;
    try { inner = await openEnvelope(env, { recipient: this.keys, senderEntry: sender }); }
    catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      this.onEvent({ type: 'dropped', eid: env.eid, from: env.from, code: error.code });
      return this.connection?.send({ t: 'take', eid: env.eid });
    }
    if (inner.kind === 'state' && env.slot === 'state') {
      const previous = this.view.nodes[env.from];
      if (!previous || env.seq > previous.seq) {
        this.view.nodes[env.from] = { seq: env.seq, at: inner.at, state: inner.body };
        await this.store.set('view', this.view);
        this.onEvent({ type: 'state', node: env.from, state: inner.body });
      }
      return; // slots stay at the relay until replaced
    }
    if (inner.kind === 'alert') {
      const key = `${env.from}|${inner.alertId}`;
      if (inner.status === 'resolved') delete this.view.alerts[key];
      else this.view.alerts[key] = { node: env.from, alertId: inner.alertId, category: inner.category, ref: inner.ref ?? null, summary: inner.summary ?? null, at: inner.at };
      await this.store.set('view', this.view);
      this.onEvent({ type: 'alert', node: env.from, alert: inner });
    } else if (inner.kind === 'response') {
      try { checkResponse(inner); } catch { inner = null; }
      if (inner) { this.waiters.get(inner.ref)?.(inner); this.waiters.delete(inner.ref); }
    } else this.onEvent({ type: 'message', from: env.from, inner });
    this.connection?.send({ t: 'take', eid: env.eid });
  }

  async putDirect(env) {
    const connection = this.connection ?? fail('NOT_CONNECTED', 'connect first');
    connection.send({ t: 'put', env });
    const answer = await connection.next(frame => (frame.t === 'stored' || frame.t === 'rejected') && frame.eid === env.eid, 15000);
    if (answer.t === 'rejected') throw new ProtocolError(answer.code, answer.message);
    return answer;
  }

  // §8.5. Resolves with the response, or {outcome:'unknown'} when none came before the deadline.
  async request(nodeId, method, params = {}, { timeoutMs = 60000, id } = {}) {
    const node = this.roster.nodes.find(entry => entry.nodeId === nodeId || entry.name === nodeId) ?? fail('UNKNOWN_NODE', `${nodeId} is not in the roster`);
    const request = makeRequest({ id, from: { controller: this.keys.id }, to: { node: node.nodeId }, method, params, deadline: this.now() + timeoutMs });
    const answer = new Promise(resolve => {
      this.waiters.set(request.id, resolve);
      const timer = setTimeout(() => { if (this.waiters.delete(request.id)) resolve({ kind: 'response', ref: request.id, outcome: 'unknown', error: { code: 'NO_RESPONSE', message: 'the machine did not answer in time' } }); }, timeoutMs);
      timer.unref?.();
    });
    try {
      const ttlMs = Math.min(this.roster.policy.envelopeTtlMs, timeoutMs + 5 * 60000);
      await this.putDirect(await sealEnvelope({ meshId: this.meshId, sender: this.keys, recipient: node, inner: request, ttlMs }));
    } catch (error) { this.waiters.delete(request.id); throw error; }
    return answer;
  }
  listThreads(nodeId, params = {}) { return this.request(nodeId, 'threads.list', params); }
  readThread(nodeId, params) { return this.request(nodeId, 'thread.read', params); }
  getState(nodeId) { return this.request(nodeId, 'state.get'); }

  // §11.2: one passkey signature per command. Keep the returned command to retry it:
  // resend() reuses its approval, and the machine answers from its record.
  async command(nodeId, action, { object, params = {}, ttlMs } = {}) {
    const node = this.roster.nodes.find(entry => entry.nodeId === nodeId || entry.name === nodeId) ?? fail('UNKNOWN_NODE', `${nodeId} is not in the roster`);
    const issuedAt = this.now(), lifetime = Math.min(ttlMs ?? this.roster.policy.approvalTtlMs, this.roster.policy.approvalTtlMs);
    const command = { kind: 'command', id: uuid(), from: { controller: this.keys.id }, meshId: this.meshId, action,
      target: { node: node.nodeId, ...(object !== undefined ? { object } : {}) }, params,
      nonce: b64u(randomBytes(16)), issuedAt, expiresAt: issuedAt + lifetime, rosterVersion: this.roster.version };
    command.auth = await this.authenticator.assert(await commandChallenge(command), { credentialId: this.entry.passkey.credentialId });
    return { command, response: await this.resend(command) };
  }
  resend(command) {
    return this.request(command.target.node, 'command', { command }, { timeoutMs: Math.max(5000, command.expiresAt - this.now()) });
  }

  // §12.3: subscription comes from PushManager.subscribe({applicationServerKey: vapidPublicKey}).
  async subscribePush(subscription) {
    const connection = this.connection ?? fail('NOT_CONNECTED', 'connect first');
    connection.send({ t: 'push.subscribe', subscription: typeof subscription.toJSON === 'function' ? subscription.toJSON() : subscription });
    await answerTo(connection, 'push.subscribe', 'push.ok');
  }
  async unsubscribePush() {
    const connection = this.connection ?? fail('NOT_CONNECTED', 'connect first');
    connection.send({ t: 'push.unsubscribe' });
    await answerTo(connection, 'push.unsubscribe', 'push.ok');
  }

  // §5.3.2: this browser lost its device keys, the passkey survived. One signature finds the
  // mesh, a second puts new device keys into the roster in place of the old ones.
  static async recover({ store, authenticator, relayUrl, relayOrigin, name, WebSocketImpl = globalThis.WebSocket, meshId: wanted, ...options }) {
    const origin = new URL(relayOrigin).origin;
    let found, credentialId;
    const first = openSocket(relayUrl, WebSocketImpl);
    try {
      const challenge = await first.next('challenge', 15000);
      const webauthn = await authenticator.assert(await recoverChallenge({ relayOrigin: challenge.relayOrigin, nonce: challenge.nonce }), {});
      credentialId = webauthn.credentialId;
      first.send({ t: 'recover.begin', credentialId, webauthn });
      found = (await answerTo(first, 'recover.begin', 'recover.chains')).meshes;
    } finally { first.close(); }
    const verified = [];
    for (const candidate of found ?? []) {
      try { const result = await verifyChain(candidate.chain); if (result.meshId === candidate.meshId) verified.push({ ...result, chain: candidate.chain }); } catch {}
    }
    const pick = verified.filter(entry => !wanted || entry.meshId === wanted);
    if (pick.length !== 1) throw new ProtocolError('RECOVER_AMBIGUOUS', pick.length ? 'this passkey controls several meshes; choose one with meshId' : 'no verifiable mesh was returned');
    const { meshId, roster, chain } = pick[0];
    const old = roster.controllers.find(entry => entry.passkey.credentialId === credentialId) ?? fail('RECOVER_FAILED', 'passkey is not a controller of this mesh');
    const device = await generateControllerDevice(name ?? old.name);
    const entry = { ...device.public, name: name ?? old.name, passkey: old.passkey };
    const next = await draftNext(roster, meshId);
    next.controllers = next.controllers.map(controller => controller.controllerId === old.controllerId ? entry : controller);
    next.revoked.push({ id: old.controllerId, at: next.issuedAt, reason: 'device keys replaced' });
    const webauthn = await authenticator.assert(await rosterChallenge(next), { credentialId });
    const signed = { roster: next, sig: { controllerId: old.controllerId, webauthn } };
    const second = openSocket(relayUrl, WebSocketImpl);
    try {
      await second.next('challenge', 15000);
      second.send({ t: 'roster.submit', meshId, chain: [signed] });
      await answerTo(second, 'roster.submit', 'roster.ok');
    } finally { second.close(); }
    await store.set('device', { signKey: device.signKey, boxKey: device.boxKey });
    await store.set('profile', { version: 1, relayUrl, relayOrigin: origin, public: entry });
    await store.set('chain', [...chain, signed]);
    await store.delete('view');
    return new Controller({ store, authenticator, WebSocketImpl, ...options }).load();
  }
}
