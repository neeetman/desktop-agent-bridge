// Test-only helpers: a software WebAuthn authenticator and roster builders.
import { WebSocket } from 'ws';
import { b64u, fromB64u, utf8, concat, sha256Bytes, randomBytes } from '../../src/relay/encoding.mjs';
import { generateNodeIdentity, loadNodeKeys, generateControllerDevice } from '../../src/relay/keys.mjs';
import { rosterChallenge, DEFAULT_POLICY, rosterHash } from '../../src/relay/roster.mjs';
import { commandChallenge } from '../../src/relay/commands.mjs';

const subtle = globalThis.crypto.subtle;
export const RP_ID = 'relay.example.net', ORIGIN = 'https://relay.example.net';

function cborHead(major, value) {
  if (value < 24) return Uint8Array.of((major << 5) | value);
  if (value < 256) return Uint8Array.of((major << 5) | 24, value);
  return Uint8Array.of((major << 5) | 25, value >> 8, value & 255);
}
function cborEncode(value) {
  if (Number.isInteger(value)) return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (value instanceof Uint8Array) return concat(cborHead(2, value.length), value);
  if (value instanceof Map) return concat(cborHead(5, value.size), ...[...value].flatMap(([k, v]) => [cborEncode(k), cborEncode(v)]));
  throw new Error('unsupported');
}
function rawToDer(raw) {
  const integer = bytes => {
    let value = bytes; while (value.length > 1 && value[0] === 0 && !(value[1] & 0x80)) value = value.slice(1);
    if (value[0] & 0x80) value = concat(Uint8Array.of(0), value);
    return concat(Uint8Array.of(2, value.length), value);
  };
  const body = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
  return concat(Uint8Array.of(0x30, body.length), body);
}

export async function createAuthenticator({ rpId = RP_ID, origin = ORIGIN, counting = true } = {}) {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const point = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const cose = cborEncode(new Map([[1, 2], [3, -7], [-1, 1], [-2, point.slice(1, 33)], [-3, point.slice(33)]]));
  const credentialId = b64u(randomBytes(16));
  let counter = 0;
  return {
    passkey: { credentialId, publicKeyCose: b64u(cose), rpId, origins: [origin] },
    async assert(challenge, { flags = 0x05, clientOrigin = origin, type = 'webauthn.get', count } = {}) {
      if (counting) counter += 1;
      const signCount = count ?? (counting ? counter : 0);
      const authData = concat(await sha256Bytes(utf8(rpId)), Uint8Array.of(flags), Uint8Array.of(signCount >>> 24, (signCount >> 16) & 255, (signCount >> 8) & 255, signCount & 255));
      const clientDataJSON = utf8(JSON.stringify({ type, challenge: b64u(challenge), origin: clientOrigin, crossOrigin: false }));
      const signed = concat(authData, await sha256Bytes(clientDataJSON));
      const raw = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, signed));
      return { credentialId, authenticatorData: b64u(authData), clientDataJSON: b64u(clientDataJSON), signature: b64u(rawToDer(raw)) };
    },
  };
}

export async function makeController(name) {
  const device = await generateControllerDevice(name);
  const authenticator = await createAuthenticator();
  return { device, authenticator, entry: { ...device.public, passkey: authenticator.passkey } };
}
export async function makeNode(name) {
  const identity = await generateNodeIdentity(name);
  return { identity, keys: await loadNodeKeys(identity), entry: identity.public };
}

export async function signRoster(roster, controller) {
  return { roster, sig: { controllerId: controller.entry.controllerId, webauthn: await controller.authenticator.assert(await rosterChallenge(roster)) } };
}
export function genesisRoster({ nodes = [], controllers }) {
  return { type: 'dab.roster/1', meshId: null, version: 1, prev: null, issuedAt: '2026-12-16T00:00:00.000Z',
    nodes: nodes.map(n => n.entry), controllers: controllers.map(c => c.entry), revoked: [], policy: { ...DEFAULT_POLICY } };
}
export async function nextRoster(current, meshId, change) {
  const next = { ...structuredClone(current), meshId, version: current.version + 1, prev: await rosterHash(current), issuedAt: '2026-12-16T01:00:00.000Z' };
  change(next);
  return next;
}

export async function signCommand(controller, command) {
  const full = { kind: 'command', from: { controller: controller.entry.controllerId }, ...command };
  return { ...full, auth: await controller.authenticator.assert(await commandChallenge(full)) };
}

// Minimal relay client for tests.
export function connect(url) {
  const socket = new WebSocket(url), frames = [], waiters = [];
  socket.on('message', data => {
    const frame = JSON.parse(data.toString());
    const index = waiters.findIndex(w => w.match(frame));
    if (index >= 0) waiters.splice(index, 1)[0].resolve(frame); else frames.push(frame);
  });
  const closed = new Promise(resolve => socket.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  return {
    socket, frames, closed,
    send: frame => socket.send(JSON.stringify(frame)),
    next(match, timeoutMs = 3000) {
      const test = typeof match === 'string' ? frame => frame.t === match : match;
      const index = frames.findIndex(test);
      if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { match: test, resolve: frame => { clearTimeout(timer); resolve(frame); } };
        const timer = setTimeout(() => { waiters.splice(waiters.indexOf(waiter), 1); reject(new Error(`timed out waiting for frame (have ${JSON.stringify(frames.map(f => f.t))})`)); }, timeoutMs);
        waiters.push(waiter);
      });
    },
    close: () => socket.close(),
  };
}
export { fromB64u };
