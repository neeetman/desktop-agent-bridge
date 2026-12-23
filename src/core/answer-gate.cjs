// The owner's per-request authorization for answering a waiting chat (docs/multi-node-relay.md §11.7).
// CommonJS and dependency-free: the in-app helpers load it too, because the check must run where
// the native request is answered, not only in the console that asks for it.
const crypto = require('node:crypto');
const fs = require('node:fs');

const TTL_MS = 2 * 60 * 1000, SKEW_MS = 60 * 1000;
const fail = (code, message, status = 403) => Object.assign(new Error(message), { code, status, dispatchNotStarted: true });

// Keys sorted, undefined left out: the same value gives the same text in every process.
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}
const sha256 = value => crypto.createHash('sha256').update(value).digest();
// JSON first, so a live object and its copy from another process agree.
const digest = value => sha256(canonical(JSON.parse(JSON.stringify(value ?? null)))).toString('hex');

const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const B64U = /^[A-Za-z0-9_-]+$/;
function checkApprover(entry) {
  const bad = message => { throw fail('BAD_APPROVER', message, 400); };
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) bad('An approver must be an object');
  if (!text(entry.id, 64) || !text(entry.name, 120)) bad('An approver needs an id and a name');
  if (!text(entry.rpId, 200) || !Array.isArray(entry.origins) || !entry.origins.length || entry.origins.length > 5 || !entry.origins.every(item => text(item, 200))) bad('An approver needs its rpId and origins');
  if (!text(entry.credentialId, 2048) || !B64U.test(entry.credentialId) || !text(entry.publicKey, 4096) || !B64U.test(entry.publicKey)) bad('An approver needs a credential and a public key');
  if (![-7, -257].includes(entry.alg)) bad('Only ES256 and RS256 passkeys are supported');
  let key;
  try { key = crypto.createPublicKey({ key: Buffer.from(entry.publicKey, 'base64url'), format: 'der', type: 'spki' }); } catch { bad('The public key cannot be read'); }
  if (key.asymmetricKeyType !== (entry.alg === -7 ? 'ec' : 'rsa')) bad('The public key does not match its algorithm');
  if (entry.alg === -257 && key.asymmetricKeyDetails.modulusLength < 2048) bad('The RSA key is too short');
  return entry;
}
// A missing file means nobody was registered; a broken one trusts nobody and says so.
function loadApprovers(file) {
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw fail('APPROVERS_UNREADABLE', 'The list of trusted passkeys cannot be read', 500); }
  if (value?.version !== 1 || !Array.isArray(value.approvers)) throw fail('APPROVERS_UNREADABLE', 'The list of trusted passkeys is malformed', 500);
  return value.approvers.map(checkApprover);
}

// The signed statement. Everything the person saw is in it: digest covers the native request.
function challenge(statement, proof) {
  return sha256(canonical({ ...statement, nonce: proof.nonce, issuedAt: proof.issuedAt, expiresAt: proof.expiresAt })).toString('base64url');
}
const answerStatement = ({ app, threadId, requestId, digest: requestDigest, answer }) =>
  ({ purpose: 'dab.answer/1', app, threadId, requestId, digest: requestDigest, answer });
const approverStatement = approver => ({ purpose: 'dab.approver/1', approver });

function verifyProof(statement, proof, { approvers, now = Date.now(), used = new Map() }) {
  if (!proof || typeof proof !== 'object') throw fail('PROOF_REQUIRED', 'This answer needs your passkey confirmation');
  const invalid = message => { throw fail('PROOF_INVALID', message); };
  if (!text(proof.nonce, 200) || !B64U.test(proof.nonce) || Buffer.from(proof.nonce, 'base64url').length < 16) invalid('The confirmation has no usable nonce');
  if (!Number.isSafeInteger(proof.issuedAt) || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= proof.issuedAt || proof.expiresAt - proof.issuedAt > TTL_MS) invalid('The confirmation has no valid lifetime');
  if (now < proof.issuedAt - SKEW_MS) invalid('The confirmation is dated in the future; check both clocks');
  if (now > proof.expiresAt + SKEW_MS) throw fail('PROOF_EXPIRED', 'The confirmation has expired; confirm again');
  for (const [nonce, until] of used) if (until < now) used.delete(nonce);
  if (used.has(proof.nonce)) throw fail('PROOF_USED', 'This confirmation was already used');
  const assertion = proof.assertion;
  if (!assertion || !['credentialId', 'authenticatorData', 'clientDataJSON', 'signature'].every(key => text(assertion[key], 8192) && B64U.test(assertion[key]))) invalid('The confirmation is malformed');
  const approver = approvers.find(item => item.credentialId === assertion.credentialId);
  if (!approver) throw fail('PROOF_UNTRUSTED', 'This machine does not trust that passkey');
  const clientBytes = Buffer.from(assertion.clientDataJSON, 'base64url'), auth = Buffer.from(assertion.authenticatorData, 'base64url');
  let client; try { client = JSON.parse(clientBytes.toString('utf8')); } catch { invalid('The confirmation is malformed'); }
  if (client?.type !== 'webauthn.get' || client.crossOrigin === true || !approver.origins.includes(client.origin)) invalid('The confirmation comes from another page');
  if (client.challenge !== challenge(statement, proof)) invalid('The confirmation is for something else');
  if (auth.length < 37 || !auth.subarray(0, 32).equals(sha256(approver.rpId))) invalid('The confirmation is for another site');
  if ((auth[32] & 0x05) !== 0x05) invalid('The confirmation was made without verifying the person');
  const key = crypto.createPublicKey({ key: Buffer.from(approver.publicKey, 'base64url'), format: 'der', type: 'spki' });
  let valid = false;
  try { valid = crypto.verify('sha256', Buffer.concat([auth, sha256(clientBytes)]), key, Buffer.from(assertion.signature, 'base64url')); } catch {}
  if (!valid) invalid('The signature is not valid');
  used.set(proof.nonce, proof.expiresAt + SKEW_MS);
  return { approverId: approver.id, name: approver.name };
}

// One gate per process that answers. approvers.json is read each time, so a removal counts at once.
function createGate(file, { now = () => Date.now() } = {}) {
  const used = new Map();
  return {
    // Throws unless the request still is the one the person saw and, where needed, the proof holds.
    authorize({ app, threadId, requestId, current, digest: seen, answer, proof, needsProof }) {
      if (current === undefined || current === null) throw fail('WAITING_GONE', 'This request is no longer waiting: it was answered or withdrawn', 409);
      if (typeof seen !== 'string' || digest(current) !== seen) throw fail('WAITING_CHANGED', 'This request has changed since it was shown; look at it again', 409);
      if (!needsProof) return null;
      return verifyProof(answerStatement({ app, threadId, requestId, digest: seen, answer }), proof, { approvers: loadApprovers(file), now: now(), used });
    },
  };
}

const isApproval = answer => answer?.decision === 'allow' || answer?.decision === 'deny';
function checkDecision(answer) {
  if (!isApproval(answer) || Object.keys(answer).length !== 1) throw fail('BAD_ANSWER', 'An approval is answered with allow or deny only', 400);
  return answer.decision;
}
// One item per question, options that were offered, and text only where the question takes it.
function checkAnswers(questions, answer) {
  const bad = message => { throw fail('BAD_ANSWER', message, 400); };
  const items = answer?.answers;
  if (!Array.isArray(items) || Object.keys(answer).length !== 1 || items.length !== questions.length) bad('Every question needs one answer');
  return questions.map(question => {
    const matching = items.filter(item => item?.id === question.id);
    if (matching.length !== 1) bad('Every question needs one answer');
    const { selected = [], text: typed } = matching[0], labels = question.options.map(option => option.label);
    if (!Array.isArray(selected) || new Set(selected).size !== selected.length || !selected.every(label => labels.includes(label))) bad('An answer names an option that was not offered');
    if (typed !== undefined && (typeof typed !== 'string' || typed.length > 8000)) bad('The written answer is not usable');
    const written = typed?.trim() ?? '';
    if (written && !question.allowText) bad('This question takes only the offered options');
    if (!selected.length && !written) bad('Every question needs an answer');
    if (!question.multiSelect && selected.length + (written ? 1 : 0) > 1) bad('This question takes one answer');
    return { id: question.id, selected, text: written };
  });
}

// Characters that change how the rest reads without being seen: bidirectional controls, zero-width
// and other control characters. They are spelled out.
// The page has the same function for question text.
const HIDDEN = /(?![\n\t\ufe0e\ufe0f])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
const visible = value => String(value).replaceAll('\r\n', '\n').replace(HIDDEN, char => '\\u{' + char.codePointAt(0).toString(16) + '}');
// Everything in a native request, readable: nothing is left out, so nothing is signed unseen.
// Only a field's name starts a line; what it holds is indented and cannot pass for another field.
function explain(value) {
  return Object.entries(value ?? {}).filter(([, item]) => item !== undefined).map(([key, item]) => {
    const text = typeof item === 'string' ? (item === '' ? '(empty)' : visible(item)) : visible(JSON.stringify(item, null, 2));
    return visible(key).replaceAll('\n', '\\n') + (text.includes('\n') ? ':\n    ' + text.replaceAll('\n', '\n    ') : ': ' + text);
  }).join('\n');
}
const DETAIL_MAX = 60000;
// What a console gets to show. current is the part of the native request the digest covers.
function describe({ requestId, current, kind, title, detail, questions, unsupported }) {
  const long = (detail?.length ?? 0) > DETAIL_MAX;
  const reason = unsupported ?? (long ? 'too_long' : null);
  return { requestId, digest: digest(current), kind, title: title ? visible(title) : null, detail: detail ? detail.slice(0, DETAIL_MAX) : null,
    questions: kind === 'input' ? questions ?? [] : [], answerable: !reason, ...(reason ? { reason } : {}), proof: kind === 'approval' };
}
// The native call was made: whatever happens now, it must not be sent again on its own.
const unknown = error => Object.assign(new Error('The answer was handed over but not confirmed; look at the chat before answering again' + (error ? ' (' + error.message + ')' : '')), { code: 'ANSWER_UNKNOWN', status: 502 });
// Codes that say nothing reached the app. Any other failure of a submitted answer is unknown.
const REFUSED = /^(?:PROOF_\w+|WAITING_\w+|ANSWER_UNSUPPORTED|BAD_ANSWER|APPROVERS_UNREADABLE|CAPABILITY_UNSUPPORTED|THREAD_NOT_FOUND|THREAD_NOT_EXPOSED)$/;
const refused = error => error?.dispatchNotStarted === true || REFUSED.test(error?.code ?? '');
async function submitted(promise) {
  try { return await promise; }
  catch (error) { if (error.code === 'ANSWER_UNKNOWN' || refused(error)) throw error; throw unknown(error); }
}
async function confirmGone(isGone, { attempts = 12, waitMs = 250 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { if (await isGone()) return { status: 'answered' }; } catch (error) { if (attempt === attempts - 1) throw unknown(error); }
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
  throw unknown();
}
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));

module.exports = { visible, refused, submitted, explain, describe, unknown, confirmGone, pick, canonical, digest, challenge, answerStatement, approverStatement, checkApprover, loadApprovers, verifyProof, createGate, checkDecision, checkAnswers, fail, TTL_MS };
