// Test-only helpers: a software WebAuthn authenticator and roster builders.
import { WebSocket } from 'ws';
import { b64u, fromB64u } from '../../src/relay/encoding.mjs';
import { createAuthenticatorState, passkeyEntry, assertWith } from '../../src/relay/soft-authenticator.mjs';
import { generateNodeIdentity, loadNodeKeys, generateControllerDevice } from '../../src/relay/keys.mjs';
import { rosterChallenge, DEFAULT_POLICY, rosterHash } from '../../src/relay/roster.mjs';
import { commandChallenge } from '../../src/relay/commands.mjs';

const subtle = globalThis.crypto.subtle;
export const RP_ID = 'relay.example.net', ORIGIN = 'https://relay.example.net';

export async function createAuthenticator({ rpId = RP_ID, origin = ORIGIN, counting = true } = {}) {
  const state = await createAuthenticatorState({ rpId, origin });
  const privateKey = await subtle.importKey('pkcs8', fromB64u(state.privateKeyPkcs8), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return {
    passkey: passkeyEntry(state),
    assert: (challenge, options = {}) => assertWith(state, privateKey, challenge, counting ? options : { count: 0, ...options }),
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

// A passkey the way the controller sees one: register() returns a 'none' attestation
// that goes through passkeyFromRegistration; assert() signs like a platform authenticator.
export async function webAuthenticator({ rpId = RP_ID, origin = ORIGIN, counting = false } = {}) {
  const { passkeyFromRegistration, registrationOptions, noneAttestation } = await import('../../src/controller/passkey.mjs');
  const state = await createAuthenticatorState({ rpId, origin });
  const privateKey = await subtle.importKey('pkcs8', fromB64u(state.privateKeyPkcs8), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const calls = [];
  return {
    state, calls,
    async register({ userName }) {
      const options = registrationOptions({ rpId, userName });
      const clientDataJSON = b64u(new TextEncoder().encode(JSON.stringify({ type: 'webauthn.create', challenge: b64u(options.challenge), origin, crossOrigin: false })));
      const attestationObject = b64u(await noneAttestation({ rpId, credentialId: state.credentialId, publicKeyCose: state.publicKeyCose }));
      return passkeyFromRegistration({ attestationObject, clientDataJSON }, { rpId, origin, challenge: options.challenge });
    },
    // Synced passkeys (iCloud Keychain) report signCount 0; counting=true models a device-bound one.
    async assert(challenge, { credentialId } = {}) {
      calls.push(credentialId ?? null);
      if (credentialId && credentialId !== state.credentialId) throw new Error('no such credential');
      return assertWith(state, privateKey, challenge, counting ? {} : { count: 0 });
    },
  };
}
