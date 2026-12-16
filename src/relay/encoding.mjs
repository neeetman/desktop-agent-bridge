// Shared by the Node relay/link and the browser controller: WebCrypto and
// standard JavaScript only, no Node built-ins.
const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true });

export class ProtocolError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
export const fail = (code, message) => { throw new ProtocolError(code, message); };

// Canonical JSON: sorted keys, undefined omitted, integers only (docs/multi-node-relay.md §3).
export function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail('NON_CANONICAL', `canonical JSON only allows safe integers, got ${value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  fail('NON_CANONICAL', `canonical JSON cannot encode ${typeof value}`);
}

export const utf8 = text => encoder.encode(text);
export const fromUtf8 = bytes => decoder.decode(bytes);

export function b64u(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64u(text, field = 'value') {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) fail('BAD_ENCODING', `${field} must be unpadded base64url`);
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
export function base32(bytes) {
  let bits = 0, value = 0, out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
};
export const randomBytes = length => globalThis.crypto.getRandomValues(new Uint8Array(length));
export const sha256Bytes = async bytes => new Uint8Array(await subtle.digest('SHA-256', bytes));
export const sha256 = async value => sha256Bytes(utf8(canonical(value)));
export const sha256B64u = async value => b64u(await sha256(value));

export function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function hmacSha256(keyBytes, bytes) {
  const key = await subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', key, bytes));
}

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export function requireString(value, field, { max = 4096 } = {}) {
  if (typeof value !== 'string' || !value || value.length > max) fail('BAD_FIELD', `${field} must be a non-empty string`);
  return value;
}
export function requireInt(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) fail('BAD_FIELD', `${field} must be a non-negative integer`);
  return value;
}
