// Node and controller identities (docs/multi-node-relay.md §4.1–4.2).
// WebCrypto only, so the controller PWA can share this module.
import { b64u, fromB64u, base32, sha256Bytes, canonical, utf8, fail, isObject, requireString } from './encoding.mjs';

const subtle = globalThis.crypto.subtle;
const ED25519 = { name: 'Ed25519' }, X25519 = { name: 'X25519' };
const ES256 = { name: 'ECDSA', namedCurve: 'P-256' }, ES256_SIGN = { name: 'ECDSA', hash: 'SHA-256' };

export const nodeIdFor = async signPub => 'n_' + base32(await sha256Bytes(signPub)).slice(0, 26);
export const controllerIdFor = async devicePub => 'c_' + base32(await sha256Bytes(devicePub)).slice(0, 26);

// What a member signs to log in to the relay (§6.1) or to wait for enrollment.
export const authPayload = ({ relayOrigin, nonce, meshId, id, ts }) =>
  utf8(canonical({ purpose: 'dab.relay-auth/1', relayOrigin, nonce, meshId, id, ts }));

const exportRaw = async key => b64u(new Uint8Array(await subtle.exportKey('raw', key)));

export async function generateNodeIdentity(name) {
  requireString(name, 'name', { max: 64 });
  const sign = await subtle.generateKey(ED25519, true, ['sign', 'verify']);
  const box = await subtle.generateKey(X25519, true, ['deriveBits']);
  const signPub = new Uint8Array(await subtle.exportKey('raw', sign.publicKey));
  return {
    public: { nodeId: await nodeIdFor(signPub), name, signPub: b64u(signPub), boxPub: await exportRaw(box.publicKey) },
    secret: {
      sign: b64u(new Uint8Array(await subtle.exportKey('pkcs8', sign.privateKey))),
      box: b64u(new Uint8Array(await subtle.exportKey('pkcs8', box.privateKey))),
    },
  };
}

// Returns the in-memory key set used by envelope and relay-auth code.
export async function loadNodeKeys(identity) {
  const pub = await validateNode(identity.public);
  return {
    id: pub.nodeId, kind: 'node', public: pub,
    signKey: await subtle.importKey('pkcs8', fromB64u(identity.secret.sign, 'secret.sign'), ED25519, false, ['sign']),
    boxKey: await subtle.importKey('pkcs8', fromB64u(identity.secret.box, 'secret.box'), X25519, false, ['deriveBits']),
  };
}

// Controller device keys stay non-extractable in the browser (IndexedDB stores CryptoKeys).
export async function generateControllerDevice(name, { extractable = false } = {}) {
  requireString(name, 'name', { max: 64 });
  const sign = await subtle.generateKey(ES256, extractable, ['sign', 'verify']);
  const box = await subtle.generateKey(X25519, extractable, ['deriveBits']);
  const devicePub = new Uint8Array(await subtle.exportKey('spki', sign.publicKey));
  const pub = { controllerId: await controllerIdFor(devicePub), name, devicePub: b64u(devicePub), boxPub: await exportRaw(box.publicKey) };
  return { id: pub.controllerId, kind: 'controller', public: pub, signKey: sign.privateKey, boxKey: box.privateKey };
}

export async function sign(keys, bytes) {
  const algorithm = keys.kind === 'node' ? ED25519 : ES256_SIGN;
  return new Uint8Array(await subtle.sign(algorithm, keys.signKey, bytes));
}

// member: a roster entry ({nodeId,...} or {controllerId,...}).
export async function verifyMemberSignature(member, bytes, signature) {
  try {
    if (member.nodeId) {
      const key = await subtle.importKey('raw', fromB64u(member.signPub, 'signPub'), ED25519, false, ['verify']);
      return await subtle.verify(ED25519, key, signature, bytes);
    }
    const key = await subtle.importKey('spki', fromB64u(member.devicePub, 'devicePub'), ES256, false, ['verify']);
    return await subtle.verify(ES256_SIGN, key, signature, bytes);
  } catch { return false; }
}

export async function deriveShared(privateBoxKey, peerBoxPub) {
  const peer = await subtle.importKey('raw', fromB64u(peerBoxPub, 'boxPub'), X25519, false, []);
  return new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: peer }, privateBoxKey, 256));
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function rawKey(value, field) {
  if (fromB64u(requireString(value, field), field).length !== 32) fail('BAD_KEY', `${field} must be a 32-byte key`);
}
export async function validateNode(entry) {
  if (!isObject(entry)) fail('BAD_MEMBER', 'node entry must be an object');
  if (!NAME.test(entry.name ?? '')) fail('BAD_MEMBER', 'node name must match [A-Za-z0-9._-], 1–64 chars');
  rawKey(entry.signPub, 'signPub'); rawKey(entry.boxPub, 'boxPub');
  if (entry.nodeId !== await nodeIdFor(fromB64u(entry.signPub))) fail('BAD_MEMBER', `nodeId does not match signPub for ${entry.name}`);
  return entry;
}
export async function validateController(entry) {
  if (!isObject(entry)) fail('BAD_MEMBER', 'controller entry must be an object');
  if (!NAME.test(entry.name ?? '')) fail('BAD_MEMBER', 'controller name must match [A-Za-z0-9._-], 1–64 chars');
  rawKey(entry.boxPub, 'boxPub');
  const devicePub = fromB64u(requireString(entry.devicePub, 'devicePub'), 'devicePub');
  try { await subtle.importKey('spki', devicePub, ES256, false, ['verify']); } catch { fail('BAD_KEY', 'devicePub must be a P-256 SPKI key'); }
  if (entry.controllerId !== await controllerIdFor(devicePub)) fail('BAD_MEMBER', `controllerId does not match devicePub for ${entry.name}`);
  const passkey = entry.passkey;
  if (!isObject(passkey)) fail('BAD_MEMBER', 'controller passkey is required');
  requireString(passkey.credentialId, 'passkey.credentialId', { max: 1024 });
  requireString(passkey.publicKeyCose, 'passkey.publicKeyCose', { max: 1024 });
  requireString(passkey.rpId, 'passkey.rpId', { max: 253 });
  if (!Array.isArray(passkey.origins) || !passkey.origins.length || !passkey.origins.every(origin => /^https:\/\/[^/]+$/.test(origin)))
    fail('BAD_MEMBER', 'passkey.origins must list https origins');
  return entry;
}
