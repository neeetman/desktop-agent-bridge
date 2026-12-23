// Questions and approvals a DeepSeek Harness chat waits on. The Host asks its answerers in a chain;
// this plugin stands first, keeps the request beside the app's own window, and whichever answers
// first wins. An answer from here withdraws the window's card through the request's signal.
import crypto from 'node:crypto';
import lib from '../../core/answer-gate.cjs';

const questionList = request => (request.questions ?? []).map(question => ({ id: question.id, header: question.header ?? null, question: question.question,
  detail: question.detail ?? null, multiSelect: question.multiSelect === true, allowText: true,
  options: (question.options ?? []).map(option => ({ label: option.label, description: option.description ?? null })) }));
// A plan review or a consent question is an approval, whatever shape it is asked in.
const intentOf = questions => questions?.find(question => question.intent)?.intent ?? null;
const kindOf = current => current.type === 'approval' || intentOf(current.questions) ? 'approval' : 'input';
const answersOf = rows => ({ answers: rows.map(row => ({ id: row.id, selected: row.selected, ...(row.text ? { custom: row.text } : {}) })) });
// The app's own review card knows the same shape: one question, the approving option and at most
// one other. With more, "deny" could not be told from another way to approve.
function reviewLabels(questions) {
  const [question] = questions, approve = intentOf(questions)?.approve, options = question?.options ?? [];
  if (questions.length !== 1 || question.multiSelect === true || options.length > 2 || !options.some(option => option.label === approve)) return null;
  return { allow: [approve], deny: options.filter(option => option.label !== approve).map(option => option.label) };
}
function questionAnswer(questions, answer) {
  if (!intentOf(questions)) return answersOf(lib.checkAnswers(questionList({ questions }), answer));
  return { answers: [{ id: questions[0].id, selected: reviewLabels(questions)[lib.checkDecision(answer)] }] };
}
const gone = () => lib.fail('WAITING_GONE', 'This request is no longer waiting: it was answered or withdrawn', 409);

export function deepseekWaiting(ctx, { gate, log = () => {} }) {
  const open = new Map();
  const sessionOf = request => request.agent?.session?.id;

  function hold(request, next, current, toNative) {
    const threadId = sessionOf(request);
    if (!threadId) return next();
    const id = crypto.randomUUID(), withdraw = new AbortController(), original = request.signal;
    // The chain passes the same request object on, so the window sees this signal.
    let replaced = false;
    try { request.signal = original ? AbortSignal.any([original, withdraw.signal]) : withdraw.signal; replaced = request.signal !== original; } catch {}
    return new Promise((resolve, reject) => {
      const finish = (settle, after) => value => {
        if (!open.delete(id)) return false;
        original?.removeEventListener('abort', stopped);
        settle(value);
        // The window still reads request.signal while its card is withdrawn: restore it after that.
        after?.();
        if (replaced) try { request.signal = original; } catch {}
        return true;
      };
      const stopped = () => finish(reject)(original.reason ?? new Error('The request was withdrawn'));
      open.set(id, { id, kind: kindOf(current), threadId, current: { id, ...current }, submit: answer => { const value = toNative(answer); if (!finish(resolve, () => withdraw.abort(new Error('Answered from the bridge console')))(value)) throw gone(); } });
      original?.addEventListener('abort', stopped, { once: true });
      if (original?.aborted) return stopped();
      Promise.resolve().then(next).then(finish(resolve), finish(reject));
    });
  }

  const listeners = [
    ['user-questions/request', (request, next) => {
      const questions = JSON.parse(JSON.stringify(request.questions ?? []));
      return hold(request, next, { type: 'question', questions }, answer => questionAnswer(questions, answer));
    }],
    ['approval/request', (request, next) => hold(request, next,
      { type: 'approval', toolName: request.toolName, callId: request.callId, reason: request.reason, ...toolCall(request) },
      answer => lib.checkDecision(answer) === 'allow' ? 'allowed-once' : 'rejected')],
  ];
  // The approval names only its tool call; its arguments are in the chat's log.
  function toolCall(request) {
    if (!request.callId) return { args: null };
    try {
      for (const event of [...(request.agent.session.snapshotEvents?.() ?? request.agent.session.events ?? [])].reverse()) {
        const found = findCall(event.data, request.callId, 0);
        if (found) return { args: found };
      }
    } catch (error) { log(error); }
    return { args: null };
  }
  function findCall(value, callId, depth) {
    if (!value || typeof value !== 'object' || depth > 6) return null;
    if ((value.id === callId || value.callId === callId) && (value.arguments ?? value.args ?? value.input) !== undefined) return value.arguments ?? value.args ?? value.input;
    for (const item of Array.isArray(value) ? value : Object.values(value)) { const found = findCall(item, callId, depth + 1); if (found) return found; }
    return null;
  }
  const disposers = listeners.map(([event, listener]) => ctx.on(event, listener, { prepend: true, global: true }));

  // Questions that outlived their tool call: the Host takes the answer as a new message.
  async function continued(threadId) {
    const service = ctx.get('userQuestions');
    if (typeof service?.answer !== 'function' || !ctx.agents.get(threadId)) return [];
    const state = await ctx.sessionController.projections({ sessionId: threadId }, AbortSignal.timeout(20000));
    return (state?.values?.userQuestions?.active ?? []).filter(item => item.state === 'continued').map(item => {
      const id = 'late:' + item.callId, questions = JSON.parse(JSON.stringify(item.questions)), current = { id, type: 'question', questions };
      return { id, kind: kindOf(current), threadId, current, submit: answer => { if (service.answer(ctx.agents.get(threadId), item.callId, questionAnswer(questions, answer)) !== true) throw gone(); } };
    });
  }
  function describe(entry) {
    const { questions, type } = entry.current;
    if (type === 'approval') return lib.describe({ requestId: entry.id, current: entry.current, kind: 'approval', title: entry.current.reason ?? entry.current.toolName,
      detail: lib.explain({ toolName: entry.current.toolName, reason: entry.current.reason, args: entry.current.args }), unsupported: entry.current.args ? undefined : 'incomplete' });
    if (entry.kind === 'approval') return lib.describe({ requestId: entry.id, current: entry.current, kind: 'approval', title: questions[0].question,
      detail: lib.explain({ question: questions[0].question, detail: questions[0].detail, options: questions[0].options }), unsupported: reviewLabels(questions) ? undefined : 'unknown_shape' });
    return lib.describe({ requestId: entry.id, current: entry.current, kind: 'input', questions: questionList({ questions }) });
  }
  return {
    // For the chat list: the first request of each chat, by chat.
    summary: () => Object.fromEntries([...open.values()].reverse().map(entry => {
      const first = entry.current.questions?.[0];
      return [entry.threadId, entry.kind === 'input'
        ? { kind: 'input', question: first?.question, options: first?.options?.map(option => option.label) }
        : { kind: 'approval', tool: entry.current.toolName, title: entry.current.reason ?? first?.question }];
    })),
    read: async ({ threadId }) => {
      const late = await continued(threadId).catch(error => { log(error); return []; });
      return { requests: [...[...open.values()].filter(entry => entry.threadId === threadId), ...late].map(describe) };
    },
    answer: async ({ threadId, requestId, digest, answer, proof, requireProof }) => {
      // Nothing is awaited between this look and the submission: the window may answer at any time.
      const late = typeof requestId === 'string' && requestId.startsWith('late:')
        ? (await continued(threadId).catch(error => { throw Object.assign(error, { dispatchNotStarted: true }); })).find(item => item.id === requestId) : null;
      const held = open.get(requestId), entry = late ?? (held?.threadId === threadId ? held : undefined);
      gate.authorize({ app: 'deepseek', threadId, requestId, current: entry?.current, digest, answer, proof, needsProof: requireProof === true || !entry || kindOf(entry.current) !== 'input' });
      if (!describe(entry).answerable) throw lib.fail('ANSWER_UNSUPPORTED', 'Answer this request in DeepSeek Harness itself', 501);
      entry.submit(answer);
      return { status: 'answered' };
    },
    dispose: () => { for (const dispose of disposers) dispose?.(); },
  };
}
