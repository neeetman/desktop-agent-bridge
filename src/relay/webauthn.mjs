// WebAuthn assertion verification (docs/multi-node-relay.md §11.3, steps 2–4).
// Supports ES256 passkeys (COSE alg -7), which iOS, Android and Windows Hello issue.
import { b64u, fromB64u, fromUtf8, utf8, concat, sha256Bytes, equalBytes, fail, isObject, requireString } from './encoding.mjs';

const subtle = globalThis.crypto.subtle;
const FLAG_UP = 0x01, FLAG_UV = 0x04;

// Minimal CBOR decoder: unsigned/negative ints, byte/text strings, arrays, maps.
export function decodeCbor(bytes) {
  let offset = 0;
  const need = count => { if (offset + count > bytes.length) fail('BAD_CBOR', 'truncated CBOR'); };
  const length = info => {
    if (info < 24) return info;
    const size = { 24: 1, 25: 2, 26: 4 }[info];
    if (!size) fail('BAD_CBOR', `unsupported CBOR length encoding ${info}`);
    need(size); let value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + bytes[offset++];
    return value;
  };
  const item = depth => {
    if (depth > 8) fail('BAD_CBOR', 'CBOR nesting is too deep');
    need(1); const head = bytes[offset++], major = head >> 5, info = head & 31;
    switch (major) {
      case 0: return length(info);
      case 1: return -1 - length(info);
      case 2: { const n = length(info); need(n); const out = bytes.slice(offset, offset + n); offset += n; return out; }
      case 3: { const n = length(info); need(n); const out = fromUtf8(bytes.slice(offset, offset + n)); offset += n; return out; }
      case 4: { const n = length(info); return Array.from({ length: n }, () => item(depth + 1)); }
      case 5: { const n = length(info), out = new Map(); for (let i = 0; i < n; i++) { const key = item(depth + 1); out.set(key, item(depth + 1)); } return out; }
      default: fail('BAD_CBOR', `unsupported CBOR major type ${major}`);
    }
  };
  const value = item(0);
  if (offset !== bytes.length) fail('BAD_CBOR', 'trailing bytes after CBOR value');
  return value;
}

export async function importCoseKey(coseB64u) {
  const key = decodeCbor(fromB64u(coseB64u, 'publicKeyCose'));
  if (!(key instanceof Map) || key.get(1) !== 2 || key.get(3) !== -7 || key.get(-1) !== 1)
    fail('UNSUPPORTED_KEY', 'only ES256 (EC2, P-256) passkeys are supported');
  const x = key.get(-2), y = key.get(-3);
  if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) fail('BAD_KEY', 'COSE key has invalid coordinates');
  return subtle.importKey('raw', concat(Uint8Array.of(4), x, y), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
}

// WebAuthn returns ASN.1 DER signatures; WebCrypto expects raw r||s.
export function derToRaw(der) {
  const bad = () => fail('BAD_SIGNATURE', 'malformed DER ECDSA signature');
  if (der[0] !== 0x30 || der[1] !== der.length - 2) bad();
  let offset = 2;
  const integer = () => {
    if (der[offset++] !== 0x02) bad();
    const length = der[offset++]; let value = der.slice(offset, offset + length); offset += length;
    if (value.length !== length || length === 0) bad();
    while (value.length > 32 && value[0] === 0) value = value.slice(1);
    if (value.length > 32) bad();
    return concat(new Uint8Array(32 - value.length), value);
  };
  const r = integer(), s = integer();
  if (offset !== der.length) bad();
  return concat(r, s);
}

export function parseAuthenticatorData(bytes) {
  if (bytes.length < 37) fail('BAD_ASSERTION', 'authenticatorData is too short');
  return {
    rpIdHash: bytes.slice(0, 32), flags: bytes[32],
    signCount: ((bytes[33] << 24) >>> 0) + (bytes[34] << 16) + (bytes[35] << 8) + bytes[36],
  };
}

// assertion: {credentialId, authenticatorData, clientDataJSON, signature} (base64url).
// passkey: the controller's roster entry passkey. challenge: Uint8Array.
// Returns {signCount}; the caller persists it and passes it back as lastSignCount.
export async function verifyAssertion({ assertion, passkey, challenge, lastSignCount = 0 }) {
  if (!isObject(assertion)) fail('BAD_ASSERTION', 'assertion must be an object');
  if (assertion.credentialId !== passkey.credentialId) fail('WRONG_CREDENTIAL', 'assertion was made with an unregistered credential');
  const clientBytes = fromB64u(requireString(assertion.clientDataJSON, 'clientDataJSON', { max: 4096 }), 'clientDataJSON');
  let client;
  try { client = JSON.parse(fromUtf8(clientBytes)); } catch { fail('BAD_ASSERTION', 'clientDataJSON is not JSON'); }
  if (client.type !== 'webauthn.get') fail('BAD_ASSERTION', 'clientDataJSON.type must be webauthn.get');
  if (client.challenge !== b64u(challenge)) fail('CHALLENGE_MISMATCH', 'assertion does not sign this action');
  if (!passkey.origins.includes(client.origin)) fail('BAD_ORIGIN', `origin ${client.origin} is not registered for this controller`);
  if (client.crossOrigin === true) fail('BAD_ORIGIN', 'cross-origin assertions are not accepted');
  const authData = fromB64u(requireString(assertion.authenticatorData, 'authenticatorData', { max: 4096 }), 'authenticatorData');
  const parsed = parseAuthenticatorData(authData);
  if (!equalBytes(parsed.rpIdHash, await sha256Bytes(utf8(passkey.rpId)))) fail('BAD_RP', 'assertion is for a different relying party');
  if (!(parsed.flags & FLAG_UP) || !(parsed.flags & FLAG_UV)) fail('USER_NOT_VERIFIED', 'assertion requires user presence and user verification');
  if ((parsed.signCount !== 0 || lastSignCount !== 0) && parsed.signCount <= lastSignCount)
    fail('SIGN_COUNT', 'authenticator signature counter did not increase (possible cloned credential)');
  const key = await importCoseKey(passkey.publicKeyCose);
  const signed = concat(authData, await sha256Bytes(clientBytes));
  const signature = derToRaw(fromB64u(requireString(assertion.signature, 'signature', { max: 512 }), 'signature'));
  if (!await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, signed)) fail('BAD_SIGNATURE', 'passkey signature is invalid');
  return { signCount: parsed.signCount };
}
