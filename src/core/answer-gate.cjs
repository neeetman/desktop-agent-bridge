// What every answer to a waiting chat goes through (docs/multi-node-relay.md §11.7): it counts only
// for the request the person was shown, as the app holds it at that moment. CommonJS and
// dependency-free: the in-app helpers load it too, because the check runs beside the native call.
const crypto = require('node:crypto');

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

// Throws unless the request still is the one the person saw.
function checkSeen(current, seen) {
  if (current === undefined || current === null) throw fail('WAITING_GONE', 'This request is no longer waiting: it was answered or withdrawn', 409);
  if (typeof seen !== 'string' || digest(current) !== seen) throw fail('WAITING_CHANGED', 'This request has changed since it was shown; look at it again', 409);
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
// Everything in a native request, readable: nothing is left out, so nothing is approved unseen.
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
    questions: kind === 'input' ? questions ?? [] : [], answerable: !reason, ...(reason ? { reason } : {}) };
}
// The native call was made: whatever happens now, it must not be sent again on its own.
const unknown = error => Object.assign(new Error('The answer was handed over but not confirmed; look at the chat before answering again' + (error ? ' (' + error.message + ')' : '')), { code: 'ANSWER_UNKNOWN', status: 502 });
// Codes that say nothing reached the app (PROOF_*: from a helper or machine of an older
// version). Any other failure of a submitted answer is unknown.
const REFUSED = /^(?:PROOF_\w+|WAITING_\w+|ANSWER_UNSUPPORTED|BAD_ANSWER|CAPABILITY_UNSUPPORTED|THREAD_NOT_FOUND|THREAD_NOT_EXPOSED)$/;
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

module.exports = { visible, refused, submitted, explain, describe, unknown, confirmGone, pick, canonical, digest, checkSeen, checkDecision, checkAnswers, fail };
