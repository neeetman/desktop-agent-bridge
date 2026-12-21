'use strict';
// Loaded into Claude's main process by the attach helper. Hands one bridge message to
// Claude's own cross-session delivery, so the recipient shows it as a "Received message
// from" card and its model reads it under the host's peer framing (no user authority).
// The envelope and escaping come from the desktop's own functions, which the build's
// profile names (manifest.peerSend) and which are checked here before every send.
const path = require('node:path');

const FROM = /^agent-bridge:[a-z][a-z0-9-]{0,31}:[A-Za-z0-9._:@-]{1,200}$/;
const MESSAGE_ID = /^agent-bridge-[A-Za-z0-9._:-]{1,128}$/;
const THREAD = /^local_[A-Za-z0-9-]{1,100}$/;
const ENVELOPE_TAG = 'cross-session-message';
const MAX_BODY = 200000;
// One native delivery per bridge message for the life of this process: the host keys
// its turn waiter by messageId and does not deduplicate, so a second call would deliver twice.
const sent = new Map();

const fail = (message, code, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const notStarted = (message, code, status = 400) => fail(message, code, { status, dispatchNotStarted: true });

function sanitizeName(value) {
  const text = String(value ?? '').replace(/\s/gu, ' ').replace(/["<>\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/gu, '').replace(/ {2,}/g, ' ').trim();
  const points = [...text];
  return points.length > 64 ? points.slice(0, 63).join('') + '\u2026' : text;
}

// Use only chunks the desktop has already loaded; never evaluate a new one.
function loadedModule(moduleCache, appPath, file) {
  if (typeof file !== 'string' || !/^[A-Za-z0-9._/-]+\.js$/.test(file) || file.split('/').includes('..'))
    throw notStarted('Invalid peer delivery module in the compatibility profile', 'CONTRACT_MISMATCH', 503);
  const exports = moduleCache[path.join(appPath, file)]?.exports;
  if (!exports) throw notStarted('Claude peer delivery module is not loaded', 'CONTRACT_MISMATCH', 503);
  return exports;
}

function contract({ moduleCache, appPath, spec }) {
  if (!spec || typeof spec !== 'object') throw notStarted('Peer delivery is not validated for this Claude build', 'CAPABILITY_UNSUPPORTED', 503);
  const envelope = loadedModule(moduleCache, appPath, spec.envelopeModule);
  const mention = loadedModule(moduleCache, appPath, spec.mentionModule);
  const build = envelope[spec.buildExport], escape = envelope[spec.escapeExport], neutralize = mention[spec.mentionExport];
  if (![build, escape, neutralize].every(fn => typeof fn === 'function'))
    throw notStarted('Claude peer delivery functions changed', 'CONTRACT_MISMATCH', 503);
  // These are pure string functions in the validated build; check their shape each time.
  const sample = build('agent-bridge:probe:1', 'Probe', 'body');
  const closing = `</${ENVELOPE_TAG}>`;
  if (sample !== `<${ENVELOPE_TAG} from="agent-bridge:probe:1" from-name="Probe">\nbody\n${closing}`)
    throw notStarted('Claude peer envelope format changed', 'CONTRACT_MISMATCH', 503);
  const escaped = escape(`x${closing}y`);
  if (typeof escaped !== 'string' || escaped.includes(closing) || typeof neutralize('x') !== 'string')
    throw notStarted('Claude peer body escaping changed', 'CONTRACT_MISMATCH', 503);
  return { build, escape, neutralize };
}

function validate(input) {
  if (!input || typeof input !== 'object') throw notStarted('Peer delivery request required', 'INVALID_ARGUMENT');
  const { threadId, from, name, body, messageId } = input;
  if (!THREAD.test(threadId ?? '')) throw notStarted('Peer delivery needs a Claude session ID', 'INVALID_ARGUMENT');
  if (!FROM.test(from ?? '')) throw notStarted('Peer sender must be an agent-bridge address', 'INVALID_ARGUMENT');
  if (!MESSAGE_ID.test(messageId ?? '')) throw notStarted('Peer delivery needs a bridge message ID', 'INVALID_ARGUMENT');
  if (typeof body !== 'string' || !body.trim() || body.length > MAX_BODY) throw notStarted('Peer message body is empty or too large', 'INVALID_ARGUMENT');
  const clean = sanitizeName(name);
  if (!clean || clean !== name) throw notStarted('Peer sender name must be plain text of at most 64 characters', 'INVALID_ARGUMENT');
  return { threadId, from, name, body, messageId };
}

async function send({ manager, moduleCache, appPath, spec }, input) {
  const request = validate(input);
  if (sent.has(request.messageId))
    throw fail('This bridge message was already handed to Claude; refusing a second native delivery', 'PEER_ALREADY_SENT', { status: 409 });
  const fns = contract({ moduleCache, appPath, spec });
  if (typeof manager?.sendPeerMessage !== 'function' || typeof manager.getSessionList !== 'function')
    throw notStarted('Claude session manager has no peer delivery', 'CONTRACT_MISMATCH', 503);
  const listed = (await manager.getSessionList())?.sessions;
  if (!Array.isArray(listed)) throw notStarted('Claude session list unavailable', 'NATIVE_UNAVAILABLE', 503);
  const target = listed.find(s => s.sessionId === request.threadId);
  if (!target) throw notStarted('Claude session not found', 'THREAD_NOT_FOUND', 404);
  if (target.isArchived) throw notStarted('Claude session is archived', 'THREAD_NOT_FOUND', 404);
  const body = fns.neutralize(fns.escape(request.body));
  const text = fns.build(request.from, request.name, body);
  if (sent.size >= 5000) sent.delete(sent.keys().next().value);
  sent.set(request.messageId, { at: Date.now() });
  const result = await manager.sendPeerMessage(request.threadId, text, {
    messageId: request.messageId,
    origin: { kind: 'peer', from: request.from, name: request.name, body },
  });
  const delivery = result?.delivery;
  sent.set(request.messageId, { at: Date.now(), delivery });
  if (!['delivered', 'queued', 'unconfirmed', 'undelivered'].includes(delivery))
    return { delivery: 'unconfirmed', reason: 'Claude returned no delivery outcome' };
  return { delivery, ...(result.reason ? { reason: String(result.reason).slice(0, 500) } : {}), ...(result.reasonCode ? { reasonCode: String(result.reasonCode) } : {}) };
}

module.exports = { send, contract, sanitizeName, FROM, MESSAGE_ID };
