// Envelopes (docs/multi-node-relay.md §7): one recipient per envelope,
// ephemeral X25519 + HKDF-SHA256 + AES-256-GCM, signed outer header.
import { canonical, utf8, fromUtf8, b64u, fromB64u, randomBytes, fail, isObject, requireString, requireInt } from './encoding.mjs';
import { sign, verifyMemberSignature, deriveShared } from './keys.mjs';

const subtle = globalThis.crypto.subtle;
export const ENVELOPE_VERSION = 1;
export const LIMITS = Object.freeze({ maxEnvelopeBytes: 256 * 1024, maxTtlMs: 7 * 24 * 3600 * 1000, skewMs: 5 * 60 * 1000 });
const MEMBER_ID = /^[nc]_[a-z2-7]{26}$/;
export const isMemberId = value => typeof value === 'string' && MEMBER_ID.test(value);

const unsignedFields = outer => { const { sig, ...rest } = outer; return rest; };
const aadFields = outer => { const { sig, ct, ...rest } = outer; return rest; };

async function contentKey(shared, eid, from, to) {
  const ikm = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: fromB64u(eid, 'eid'), info: utf8(`dab.envelope/1|${from}|${to}`) },
    ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// sender: keys from loadNodeKeys/generateControllerDevice. recipient: roster entry.
export async function sealEnvelope({ meshId, sender, recipient, inner, ttlMs = LIMITS.maxTtlMs, now = Date.now() }) {
  const to = recipient.nodeId ?? recipient.controllerId;
  if (!isMemberId(to)) fail('BAD_RECIPIENT', 'recipient must be a roster member');
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > LIMITS.maxTtlMs) fail('BAD_TTL', `ttlMs must be 1..${LIMITS.maxTtlMs}`);
  checkInnerSender(inner, sender.id);
  const ephemeral = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
  const header = {
    v: ENVELOPE_VERSION, eid: b64u(randomBytes(16)), meshId, from: sender.id, to,
    createdAt: now, expiresAt: now + ttlMs,
    epk: b64u(new Uint8Array(await subtle.exportKey('raw', ephemeral.publicKey))),
    iv: b64u(randomBytes(12)),
  };
  const shared = await deriveShared(ephemeral.privateKey, recipient.boxPub);
  const key = await contentKey(shared, header.eid, header.from, header.to);
  const ct = new Uint8Array(await subtle.encrypt(
    { name: 'AES-GCM', iv: fromB64u(header.iv), additionalData: utf8(canonical(header)) }, key, utf8(canonical(inner))));
  const outer = { ...header, ct: b64u(ct) };
  outer.sig = b64u(await sign(sender, utf8(canonical(unsignedFields(outer)))));
  if (envelopeSize(outer) > LIMITS.maxEnvelopeBytes) fail('ENVELOPE_TOO_LARGE', `envelope exceeds ${LIMITS.maxEnvelopeBytes} bytes`);
  return outer;
}

export const envelopeSize = outer => utf8(canonical(outer)).length;

// Structural checks the relay and the recipient both apply. Does not check membership.
export function checkOuter(outer, { now = Date.now(), limits = LIMITS } = {}) {
  if (!isObject(outer)) fail('BAD_ENVELOPE', 'envelope must be an object');
  const allowed = new Set(['v', 'eid', 'meshId', 'from', 'to', 'createdAt', 'expiresAt', 'epk', 'iv', 'ct', 'sig']);
  for (const key of Object.keys(outer)) if (!allowed.has(key)) fail('BAD_ENVELOPE', `unexpected envelope field ${key}`);
  if (outer.v !== ENVELOPE_VERSION) fail('BAD_VERSION', `unsupported envelope version ${outer.v}`);
  if (fromB64u(requireString(outer.eid, 'eid'), 'eid').length !== 16) fail('BAD_ENVELOPE', 'eid must be 16 bytes');
  requireString(outer.meshId, 'meshId', { max: 64 });
  if (!isMemberId(outer.from) || !isMemberId(outer.to)) fail('BAD_ENVELOPE', 'from/to must be member ids');
  requireInt(outer.createdAt, 'createdAt'); requireInt(outer.expiresAt, 'expiresAt');
  if (outer.expiresAt <= outer.createdAt || outer.expiresAt - outer.createdAt > limits.maxTtlMs) fail('BAD_TTL', 'envelope lifetime is out of range');
  if (outer.createdAt > now + limits.skewMs) fail('CLOCK_SKEW', 'envelope was created in the future');
  if (outer.expiresAt <= now) fail('EXPIRED', 'envelope has expired');
  if (fromB64u(requireString(outer.epk, 'epk'), 'epk').length !== 32) fail('BAD_ENVELOPE', 'epk must be 32 bytes');
  if (fromB64u(requireString(outer.iv, 'iv'), 'iv').length !== 12) fail('BAD_ENVELOPE', 'iv must be 12 bytes');
  fromB64u(requireString(outer.ct, 'ct', { max: limits.maxEnvelopeBytes * 2 }), 'ct');
  fromB64u(requireString(outer.sig, 'sig'), 'sig');
  if (envelopeSize(outer) > limits.maxEnvelopeBytes) fail('ENVELOPE_TOO_LARGE', `envelope exceeds ${limits.maxEnvelopeBytes} bytes`);
  return outer;
}

export async function verifyOuter(outer, senderEntry) {
  if (!await verifyMemberSignature(senderEntry, utf8(canonical(unsignedFields(outer))), fromB64u(outer.sig, 'sig')))
    fail('BAD_SIGNATURE', `envelope ${outer.eid} is not signed by ${outer.from}`);
}

// recipient: own keys; senderEntry: the sender's roster entry.
export async function openEnvelope(outer, { recipient, senderEntry, now = Date.now() }) {
  checkOuter(outer, { now });
  if (outer.to !== recipient.id) fail('WRONG_RECIPIENT', `envelope ${outer.eid} is addressed to ${outer.to}`);
  const senderId = senderEntry.nodeId ?? senderEntry.controllerId;
  if (outer.from !== senderId) fail('WRONG_SENDER', 'sender entry does not match envelope.from');
  await verifyOuter(outer, senderEntry);
  const shared = await deriveShared(recipient.boxKey, outer.epk);
  const key = await contentKey(shared, outer.eid, outer.from, outer.to);
  let plain;
  try {
    plain = new Uint8Array(await subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64u(outer.iv), additionalData: utf8(canonical(aadFields(outer))) }, key, fromB64u(outer.ct)));
  } catch { fail('DECRYPT_FAILED', `envelope ${outer.eid} could not be decrypted`); }
  const inner = JSON.parse(fromUtf8(plain));
  checkInnerSender(inner, outer.from);
  return inner;
}

// §7.3: the inner sender must be the signer of the outer envelope.
function checkInnerSender(inner, senderId) {
  if (!isObject(inner)) fail('BAD_INNER', 'inner payload must be an object');
  requireString(inner.kind, 'inner.kind', { max: 64 });
  requireString(inner.id, 'inner.id', { max: 256 });
  const claimed = inner.from?.node ?? inner.from?.controller;
  if (claimed !== senderId) fail('SENDER_MISMATCH', `inner sender ${claimed} does not match envelope sender ${senderId}`);
}
