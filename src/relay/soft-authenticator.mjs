// A software WebAuthn authenticator (ES256). It produces the same assertions a
// passkey does, so rosters and commands verify unchanged. It is weaker than a
// real passkey: the key lives in a file, and its UV flag is set without any
// biometric check. Use it only as an interim or backup controller.
import { b64u, utf8, concat, sha256Bytes, randomBytes } from './encoding.mjs';

const subtle = globalThis.crypto.subtle;

function cborHead(major, value) {
  if (value < 24) return Uint8Array.of((major << 5) | value);
  if (value < 256) return Uint8Array.of((major << 5) | 24, value);
  return Uint8Array.of((major << 5) | 25, value >> 8, value & 255);
}
export function cborEncode(value) {
  if (Number.isInteger(value)) return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (value instanceof Uint8Array) return concat(cborHead(2, value.length), value);
  if (value instanceof Map) return concat(cborHead(5, value.size), ...[...value].flatMap(([k, v]) => [cborEncode(k), cborEncode(v)]));
  throw new Error('unsupported CBOR value');
}
export function rawToDer(raw) {
  const integer = bytes => {
    let value = bytes; while (value.length > 1 && value[0] === 0 && !(value[1] & 0x80)) value = value.slice(1);
    if (value[0] & 0x80) value = concat(Uint8Array.of(0), value);
    return concat(Uint8Array.of(2, value.length), value);
  };
  const body = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
  return concat(Uint8Array.of(0x30, body.length), body);
}

// state: {credentialId, privateKeyPkcs8, publicKeyCose, rpId, origin, counter}; counter is updated in place.
export async function createAuthenticatorState({ rpId, origin }) {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const point = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const cose = cborEncode(new Map([[1, 2], [3, -7], [-1, 1], [-2, point.slice(1, 33)], [-3, point.slice(33)]]));
  return { credentialId: b64u(randomBytes(16)), privateKeyPkcs8: b64u(new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey))),
    publicKeyCose: b64u(cose), rpId, origin, counter: 0 };
}

export function passkeyEntry(state) {
  return { credentialId: state.credentialId, publicKeyCose: state.publicKeyCose, rpId: state.rpId, origins: [state.origin] };
}

// options are for tests only (flags, a different client origin or type, a fixed count).
export async function assertWith(state, privateKey, challenge, { flags = 0x05, clientOrigin = state.origin, type = 'webauthn.get', count } = {}) {
  const signCount = count ?? ++state.counter;
  const authData = concat(await sha256Bytes(utf8(state.rpId)), Uint8Array.of(flags),
    Uint8Array.of(signCount >>> 24, (signCount >> 16) & 255, (signCount >> 8) & 255, signCount & 255));
  const clientDataJSON = utf8(JSON.stringify({ type, challenge: b64u(challenge), origin: clientOrigin, crossOrigin: false }));
  const raw = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, concat(authData, await sha256Bytes(clientDataJSON))));
  return { credentialId: state.credentialId, authenticatorData: b64u(authData), clientDataJSON: b64u(clientDataJSON), signature: b64u(rawToDer(raw)) };
}
