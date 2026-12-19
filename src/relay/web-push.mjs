// Web Push for the relay (docs/multi-node-relay.md §12.3): RFC 8291 (aes128gcm)
// payload encryption and RFC 8292 VAPID, with Node's crypto. Runs only on the relay.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { b64u, fromB64u } from './encoding.mjs';

// Push services the relay will contact; anything else is refused at subscribe time.
export const PUSH_HOSTS = Object.freeze(['web.push.apple.com', 'fcm.googleapis.com', 'updates.push.services.mozilla.com']);
const WINDOWS_PUSH = /\.notify\.windows\.com$/;

export function checkSubscription(subscription, { hosts = PUSH_HOSTS } = {}) {
  const fail = message => { throw Object.assign(new Error(message), { code: 'PUSH_ENDPOINT_REJECTED' }); };
  if (!subscription || typeof subscription !== 'object') fail('subscription must be an object');
  let url;
  try { url = new URL(subscription.endpoint); } catch { fail('endpoint must be a URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) fail('endpoint must be a plain https URL');
  if (!hosts.includes(url.hostname) && !WINDOWS_PUSH.test(url.hostname)) fail(`push service ${url.hostname} is not allowed`);
  if (subscription.endpoint.length > 2048) fail('endpoint is too long');
  const p256dh = fromB64u(String(subscription.keys?.p256dh ?? ''), 'p256dh'), auth = fromB64u(String(subscription.keys?.auth ?? ''), 'auth');
  if (p256dh.length !== 65 || p256dh[0] !== 4) fail('keys.p256dh must be an uncompressed P-256 public key');
  if (auth.length !== 16) fail('keys.auth must be 16 bytes');
  return { endpoint: url.href, keys: { p256dh: b64u(p256dh), auth: b64u(auth) } };
}

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

// RFC 8291 §3.4 and RFC 8188: one record, rs = 4096.
export function encryptPayload(plaintext, { p256dh, auth }, { salt = crypto.randomBytes(16) } = {}) {
  const serverKeys = crypto.createECDH('prime256v1'); serverKeys.generateKeys();
  const uaPublic = Buffer.from(fromB64u(p256dh, 'p256dh')), authSecret = Buffer.from(fromB64u(auth, 'auth'));
  const asPublic = serverKeys.getPublicKey();
  const shared = serverKeys.computeSecret(uaPublic);
  const ikm = hmac(hmac(authSecret, shared), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.of(1)]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.of(1)])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.of(1)])).subarray(0, 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.of(2)])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.of(asPublic.length), asPublic, body]);
}

// The browser's side of RFC 8291; used by tests to prove a subscriber can read the payload.
export function decryptPayload(body, { privateKey, p256dh, auth }) {
  const salt = body.subarray(0, 16), idlen = body[20], asPublic = body.subarray(21, 21 + idlen), ciphertext = body.subarray(21 + idlen);
  const ecdh = crypto.createECDH('prime256v1'); ecdh.setPrivateKey(privateKey);
  const shared = ecdh.computeSecret(asPublic);
  const uaPublic = Buffer.from(fromB64u(p256dh, 'p256dh'));
  const ikm = hmac(hmac(Buffer.from(fromB64u(auth, 'auth')), shared), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.of(1)]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.of(1)])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.of(1)])).subarray(0, 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(-16));
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
  const end = plain.lastIndexOf(2);
  if (end < 0) throw new Error('missing padding delimiter');
  return plain.subarray(0, end).toString('utf8');
}

// VAPID keys live in the relay's data directory, readable only by the service account.
export function loadVapidKeys(file) {
  let jwk;
  try { jwk = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' });
    fs.writeFileSync(file, JSON.stringify(jwk), { mode: 0o600, flag: 'wx' });
  }
  return vapidKeysFromJwk(jwk);
}
export function vapidKeysFromJwk(jwk) {
  const privateKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  const publicRaw = Buffer.concat([Buffer.of(4), Buffer.from(fromB64u(jwk.x, 'x')), Buffer.from(fromB64u(jwk.y, 'y'))]);
  return { privateKey, publicKey: b64u(publicRaw) };
}

// RFC 8292: a JWT for the push service's origin, signed with ES256.
export function vapidHeader(endpoint, { privateKey, publicKey }, subject, now = Date.now()) {
  const encode = value => b64u(Buffer.from(JSON.stringify(value)));
  const unsigned = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`;
  const signature = crypto.sign('sha256', Buffer.from(unsigned), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(signature)}, k=${publicKey}`;
}

// Returns {status, gone}; gone means the subscription no longer exists and should be deleted.
export async function sendPush(subscription, payload, { vapid, subject, fetchImpl = fetch, ttlSeconds = 86400, now = Date.now() }) {
  const body = encryptPayload(JSON.stringify(payload), subscription.keys);
  const response = await fetchImpl(subscription.endpoint, {
    method: 'POST', body,
    headers: { Authorization: vapidHeader(subscription.endpoint, vapid, subject, now), 'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream', TTL: String(ttlSeconds), Urgency: 'normal' },
    signal: AbortSignal.timeout(15000),
  });
  return { status: response.status, gone: response.status === 404 || response.status === 410 };
}
