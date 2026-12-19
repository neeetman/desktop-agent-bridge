// Passkeys for the controller (docs/multi-node-relay.md §5.3, §11.3): registration
// options, checking a registration, and turning WebAuthn credentials into the
// assertion objects that rosters and commands carry. No Node APIs: the PWA imports it.
import { b64u, fromB64u, fromUtf8, utf8, sha256Bytes, equalBytes, randomBytes, fail, isObject } from '../relay/encoding.mjs';
import { decodeCbor, importCoseKey, parseAuthenticatorData } from '../relay/webauthn.mjs';
import { cborEncode } from '../relay/soft-authenticator.mjs';

const FLAG_UP = 0x01, FLAG_UV = 0x04, FLAG_AT = 0x40, FLAG_ED = 0x80;

// navigator.credentials.create({publicKey}) options: ES256 only, a discoverable credential
// (so recovery can find it without a stored id), user verification, no attestation.
export function registrationOptions({ rpId, rpName = 'Desktop Agent Bridge', userName, userId = randomBytes(16), challenge = randomBytes(32) }) {
  return {
    rp: { id: rpId, name: rpName },
    user: { id: userId, name: userName, displayName: userName },
    challenge,
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    attestation: 'none',
    timeout: 120000,
  };
}

// registration: {attestationObject, clientDataJSON} as base64url. Returns the roster passkey entry.
export async function passkeyFromRegistration(registration, { rpId, origin, challenge }) {
  if (!isObject(registration)) fail('BAD_REGISTRATION', 'registration must be an object');
  const client = JSON.parse(fromUtf8(fromB64u(String(registration.clientDataJSON ?? ''), 'clientDataJSON')));
  if (client.type !== 'webauthn.create') fail('BAD_REGISTRATION', 'clientDataJSON.type must be webauthn.create');
  if (client.challenge !== b64u(challenge)) fail('CHALLENGE_MISMATCH', 'registration does not answer this challenge');
  if (client.origin !== origin || client.crossOrigin === true) fail('BAD_ORIGIN', `registration came from ${client.origin}`);
  const attestation = decodeCbor(fromB64u(String(registration.attestationObject ?? ''), 'attestationObject'));
  if (!(attestation instanceof Map) || !(attestation.get('authData') instanceof Uint8Array)) fail('BAD_REGISTRATION', 'attestationObject has no authData');
  const authData = attestation.get('authData'), parsed = parseAuthenticatorData(authData);
  if (!equalBytes(parsed.rpIdHash, await sha256Bytes(utf8(rpId)))) fail('BAD_RP', 'registration is for a different relying party');
  if (!(parsed.flags & FLAG_UP) || !(parsed.flags & FLAG_UV)) fail('USER_NOT_VERIFIED', 'registration requires user presence and verification');
  if (!(parsed.flags & FLAG_AT)) fail('BAD_REGISTRATION', 'registration carries no credential');
  // Extensions would follow the key; none are requested, so their presence is refused.
  if (parsed.flags & FLAG_ED) fail('BAD_REGISTRATION', 'unexpected extension data');
  if (authData.length < 55) fail('BAD_REGISTRATION', 'attested credential data is truncated');
  const idLength = (authData[53] << 8) | authData[54];
  if (authData.length < 55 + idLength + 1) fail('BAD_REGISTRATION', 'attested credential data is truncated');
  const credentialId = authData.slice(55, 55 + idLength), publicKeyCose = b64u(authData.slice(55 + idLength));
  await importCoseKey(publicKeyCose); // ES256 only; also checks the key is the whole remainder
  return { credentialId: b64u(credentialId), publicKeyCose, rpId, origins: [origin] };
}

const bytes = value => new Uint8Array(value instanceof ArrayBuffer ? value : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));

// A PublicKeyCredential from navigator.credentials.get, as roster and command signatures carry it.
export function assertionFromCredential(credential) {
  const response = credential.response;
  return { credentialId: b64u(bytes(credential.rawId)), authenticatorData: b64u(bytes(response.authenticatorData)),
    clientDataJSON: b64u(bytes(response.clientDataJSON)), signature: b64u(bytes(response.signature)) };
}

// The authenticator a Controller uses: register() once, assert() for every signature.
// credentialId may be omitted in assert() (recovery): the platform lets the person pick.
export function browserAuthenticator({ rpId, origin, credentials = globalThis.navigator?.credentials }) {
  return {
    rpId, origin,
    async register({ userName }) {
      const options = registrationOptions({ rpId, userName });
      const credential = await credentials.create({ publicKey: options });
      return passkeyFromRegistration({ attestationObject: b64u(bytes(credential.response.attestationObject)), clientDataJSON: b64u(bytes(credential.response.clientDataJSON)) },
        { rpId, origin, challenge: options.challenge });
    },
    async assert(challenge, { credentialId } = {}) {
      const credential = await credentials.get({ publicKey: { rpId, challenge, userVerification: 'required', timeout: 120000,
        ...(credentialId ? { allowCredentials: [{ type: 'public-key', id: fromB64u(credentialId, 'credentialId') }] } : {}) } });
      return assertionFromCredential(credential);
    },
  };
}

// Builds a 'none' attestation object the way a platform authenticator does (used by tests and the soft authenticator).
export async function noneAttestation({ rpId, credentialId, publicKeyCose, flags = FLAG_UP | FLAG_UV | FLAG_AT, signCount = 0 }) {
  const id = fromB64u(credentialId, 'credentialId'), cose = fromB64u(publicKeyCose, 'publicKeyCose');
  const authData = new Uint8Array([...await sha256Bytes(utf8(rpId)), flags, signCount >>> 24, (signCount >> 16) & 255, (signCount >> 8) & 255, signCount & 255,
    ...new Uint8Array(16), id.length >> 8, id.length & 255, ...id, ...cose]);
  return concatCbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
}
// cborEncode handles ints, bytes and maps; attestation objects also need text strings.
function concatCbor(map) {
  const text = value => { const raw = utf8(value); return new Uint8Array([0x60 | raw.length, ...raw]); };
  const parts = [new Uint8Array([0xa0 | map.size])];
  for (const [key, value] of map) { parts.push(text(key)); parts.push(typeof value === 'string' ? text(value) : cborEncode(value)); }
  return new Uint8Array(parts.flatMap(part => [...part]));
}
