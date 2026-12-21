// A controller kept on this computer (docs/multi-node-relay.md §5): creates the
// mesh, enrolls machines and revokes them, until a phone controller takes over.
// Its keys are DPAPI-protected like the node identity. Its passkey is a
// software authenticator: anyone who can run code as this Windows user can
// sign roster changes, so add a phone controller and revoke this one later.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from '../lib/json-storage.mjs';
import { b64u, fromB64u, ProtocolError } from './encoding.mjs';
import { parseEnrollLink } from './enroll-link.mjs';
import { generateControllerDevice, validateNode, validateController, sign, authPayload } from './keys.mjs';
import { DEFAULT_POLICY, rosterHash, rosterChallenge, verifyChain, meshIdOf, enrollmentMac, member } from './roster.mjs';
import { createAuthenticatorState, passkeyEntry, assertWith } from './soft-authenticator.mjs';
import { openSocket } from './relay-link.mjs';
import { dpapiProtector, plainProtector } from './node-store.mjs';

const subtle = globalThis.crypto.subtle;

export { parseEnrollLink };

export class SoftController {
  constructor(directory, { protector = process.platform === 'win32' ? dpapiProtector : plainProtector, WebSocketImpl } = {}) {
    Object.assign(this, { directory, protector, WebSocketImpl });
    this.file = path.join(directory, 'controller.json'); this.chainDir = path.join(directory, 'roster');
  }
  exists() { return fs.existsSync(this.file); }

  // meshId: set when this controller joins a mesh that another controller created (joinCode).
  async create({ name, relayUrl, relayOrigin, meshId = null }) {
    if (this.exists()) throw new Error('a controller already exists here');
    const origin = new URL(relayOrigin).origin, rpId = new URL(relayOrigin).hostname;
    const device = await generateControllerDevice(name, { extractable: true });
    const auth = await createAuthenticatorState({ rpId, origin });
    const exportKey = async key => b64u(new Uint8Array(await subtle.exportKey('pkcs8', key)));
    const { privateKeyPkcs8, ...authPublic } = auth;
    fs.mkdirSync(this.directory, { recursive: true });
    writeJson(this.file, {
      version: 1, kind: 'soft-controller', relayUrl, relayOrigin: origin, ...(meshId ? { meshId } : {}),
      public: { ...device.public, passkey: passkeyEntry(auth) }, auth: authPublic,
      secret: { protection: this.protector.scheme, device: this.protector.protect(await exportKey(device.signKey)),
        box: this.protector.protect(await exportKey(device.boxKey)), passkey: this.protector.protect(privateKeyPkcs8) },
    });
    try { fs.chmodSync(this.file, 0o600); } catch {}
    return this.load();
  }

  async load() {
    const stored = readJson(this.file);
    if (stored.secret.protection !== this.protector.scheme) throw new Error(`controller keys are protected with ${stored.secret.protection}`);
    this.stored = stored; this.entry = stored.public;
    this.keys = { id: stored.public.controllerId, kind: 'controller', public: stored.public,
      signKey: await subtle.importKey('pkcs8', fromB64u(this.protector.unprotect(stored.secret.device)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']),
      boxKey: await subtle.importKey('pkcs8', fromB64u(this.protector.unprotect(stored.secret.box)), { name: 'X25519' }, false, ['deriveBits']) };
    this.passkeyKey = await subtle.importKey('pkcs8', fromB64u(this.protector.unprotect(stored.secret.passkey)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    return this;
  }
  // Each signature advances the counter; it is saved before anything leaves this machine.
  async signRoster(roster) {
    // Another process (the console, the CLI) may have signed since this one loaded: continue from
    // the counter on disk, or the relay refuses the signature as a possible cloned credential.
    this.stored.auth = readJson(this.file).auth;
    const webauthn = await assertWith(this.stored.auth, this.passkeyKey, await rosterChallenge(roster));
    writeJson(this.file, this.stored);
    return { roster, sig: { controllerId: this.entry.controllerId, webauthn } };
  }

  chain() {
    if (!fs.existsSync(this.chainDir)) return [];
    return fs.readdirSync(this.chainDir).filter(name => /^\d+\.json$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b))
      .map(name => readJson(path.join(this.chainDir, name)));
  }
  saveChain(list) { fs.mkdirSync(this.chainDir, { recursive: true }); for (const signed of list) writeJson(path.join(this.chainDir, `${signed.roster.version}.json`), signed); }

  async session(meshId) {
    const connection = openSocket(this.stored.relayUrl, this.WebSocketImpl);
    const challenge = await connection.next('challenge', 15000);
    if (!meshId) return connection;
    const ts = Date.now();
    connection.send({ t: 'auth', meshId, id: this.keys.id, ts, sig: b64u(await sign(this.keys, authPayload({ relayOrigin: challenge.relayOrigin, nonce: challenge.nonce, meshId, id: this.keys.id, ts }))) });
    const ready = await connection.next(frame => frame.t === 'ready' || frame.t === 'error', 15000);
    if (ready.t === 'error') { connection.socket.close(); throw new ProtocolError(ready.code, ready.message); }
    return connection;
  }
  async expect(connection, t) {
    const frame = await connection.next(f => f.t === t || f.t === 'error', 15000);
    if (frame.t === 'error') throw new ProtocolError(frame.code, frame.message);
    return frame;
  }
  async offer(connection, chain, payloads) {
    const latest = chain.at(-1).roster, sent = [];
    for (const payload of payloads) {
      connection.send({ t: 'enroll.offer', nodeId: payload.nodeId, payload: { chain, mac: await enrollmentMac(fromB64u(payload.code), latest) } });
      await this.expect(connection, 'enroll.sent'); sent.push(payload.name);
    }
    return sent;
  }
  async nodesFrom(links) {
    const payloads = links.map(parseEnrollLink);
    for (const payload of payloads) await validateNode({ nodeId: payload.nodeId, name: payload.name, signPub: payload.signPub, boxPub: payload.boxPub });
    return payloads;
  }

  async createMesh({ token, links }) {
    if (this.chain().length) throw new Error('this controller already manages a mesh');
    if (!token) throw new Error('the relay mesh-creation token is required');
    const payloads = await this.nodesFrom(links);
    const roster = { type: 'dab.roster/1', meshId: null, version: 1, prev: null, issuedAt: new Date().toISOString(),
      nodes: payloads.map(({ nodeId, name, signPub, boxPub }) => ({ nodeId, name, signPub, boxPub })), controllers: [this.entry], revoked: [], policy: { ...DEFAULT_POLICY } };
    const signed = await this.signRoster(roster);
    const meshId = await meshIdOf(roster);
    const connection = await this.session(null);
    try {
      connection.send({ t: 'genesis', token, signed });
      await this.expect(connection, 'mesh');
      this.saveChain([signed]);
      return { meshId, version: 1, enrolled: await this.offer(connection, [signed], payloads) };
    } finally { connection.socket.close(); }
  }

  // Every machine may hold a controller, so another one may have signed since this copy was saved:
  // bring the chain up to the relay's first (in the session given, or a new one).
  async sync(connection = null) {
    const chain = this.chain();
    const meshId = chain.length ? (await verifyChain(chain)).meshId : this.stored.meshId;
    if (!meshId) throw new Error('no mesh yet; run controller mesh first, or join one with controller join');
    const own = connection ?? await this.session(meshId);
    try {
      const have = chain.at(-1)?.roster.version ?? 0;
      own.send({ t: 'roster.get', fromVersion: have });
      const newer = (await this.expect(own, 'roster')).chain.filter(signed => signed.roster?.version > have);
      const merged = [...chain, ...newer];
      const verified = await verifyChain(merged);
      if (verified.meshId !== meshId) throw new Error('the relay returned another mesh\'s roster');
      if (!member(verified.roster, this.entry.controllerId)) throw new Error('this controller is not in the roster yet; add it from a controller already in the mesh (controller add-controller)');
      if (newer.length) this.saveChain(newer);
      return { meshId, roster: verified.roster, chain: merged, fetched: newer.length };
    } finally { if (!connection) own.socket.close(); }
  }

  // The public part another controller needs to add this one: no secret key is in it.
  joinCode() { return b64u(new TextEncoder().encode(JSON.stringify({ v: 1, entry: this.entry }))); }

  async update(change) {
    const meshId = this.chain().length ? (await verifyChain(this.chain())).meshId : this.stored.meshId;
    if (!meshId) throw new Error('no mesh yet; run controller mesh first');
    const connection = await this.session(meshId);
    try {
      const { roster: current, chain } = await this.sync(connection);
      const next = { ...structuredClone(current), meshId, version: current.version + 1, prev: await rosterHash(current), issuedAt: new Date().toISOString() };
      const payloads = await change(next);
      const signed = await this.signRoster(next);
      connection.send({ t: 'roster', chain: [signed] });
      await this.expect(connection, 'roster.ok');
      this.saveChain([signed]);
      const enrolled = payloads?.length ? await this.offer(connection, [...chain, signed], payloads) : [];
      return { meshId, version: next.version, enrolled };
    } finally { connection.socket.close(); }
  }
  // Adds new machines, or re-offers the current roster to machines already listed (with their new code).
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
  // A machine's name lives in the signed roster: renaming it is a new roster version.
  // Its nodeId and keys stay the same, so nothing on that machine has to change.
  async renameNode({ node, name }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name ?? '')) throw new Error('a machine name uses letters, digits, dot, underscore or hyphen, starts with a letter or digit, up to 64 characters');
    return this.update(async next => {
      const target = next.nodes.find(entry => entry.nodeId === node || entry.name === node);
      if (!target) throw new Error(`${node} is not a machine in the roster`);
      if (target.name === name) throw new Error(`${node} is already called ${name}`);
      if ([...next.nodes, ...next.controllers].some(entry => entry !== target && entry.name === name)) throw new Error(`another member already uses the name ${name}`);
      target.name = name;
      return [];
    });
  }
  // Adds another machine's software controller (its joinCode); it may then sign rosters too.
  addController({ code }) {
    return this.update(async next => {
      let entry;
      try { ({ entry } = JSON.parse(new TextDecoder().decode(fromB64u(String(code))))); } catch { throw new Error('not a controller join code'); }
      await validateController(entry);
      if (next.controllers.some(c => c.controllerId === entry.controllerId)) throw new Error(`${entry.name} is already a controller in this mesh`);
      if (next.revoked.some(r => r.id === entry.controllerId)) throw new Error(`${entry.name} was revoked; create a new controller on that machine`);
      if ([...next.nodes, ...next.controllers].some(m => m.name === entry.name)) throw new Error(`another member already uses the name ${entry.name}`);
      next.controllers.push(entry);
      return [];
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
        next.revoked.push({ id, at: new Date().toISOString(), reason });
      }
      return [];
    });
  }
  async status() {
    const chain = this.chain();
    const base = { controller: { controllerId: this.entry.controllerId, name: this.entry.name, kind: 'soft' }, relayUrl: this.stored.relayUrl };
    if (!chain.length) return { ...base, meshId: null };
    const { meshId, roster } = await verifyChain(chain);
    return { ...base, meshId, version: roster.version, nodes: roster.nodes.map(({ nodeId, name }) => ({ nodeId, name })),
      controllers: roster.controllers.map(({ controllerId, name }) => ({ controllerId, name })), revoked: roster.revoked };
  }
}
