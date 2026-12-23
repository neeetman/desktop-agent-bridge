// Reads and answers the requests a Claude chat waits on, through the call its own card uses
// (LocalSessions.respondToToolPermission). lib is answer-gate.cjs, handed in because this file
// also runs from the flat helper package inside Claude's main process.
module.exports = lib => {
  const KEYS = ['requestId', 'toolName', 'input', 'title', 'description', 'decisionReason', 'blockedPath'];
  const current = item => lib.pick(item, KEYS);
  // Answers are filed under the question's own text, so two equal questions cannot be told apart.
  function questions(item) {
    const list = item?.toolName === 'AskUserQuestion' ? item.input?.questions : null;
    if (!Array.isArray(list) || !list.length) return null;
    const known = list.every(question => typeof question?.question === 'string' && question.question &&
      Array.isArray(question.options) && question.options.every(option => typeof option?.label === 'string' && option.label));
    if (!known || new Set(list.map(question => question.question)).size !== list.length) return null;
    return list.map((question, index) => ({ id: 'q' + (index + 1), header: question.header ?? null, question: question.question,
      multiSelect: question.multiSelect === true, allowText: true,
      options: question.options.map(option => ({ label: option.label, description: option.description ?? null, preview: option.preview ?? null })) }));
  }
  const asks = item => item?.toolName === 'AskUserQuestion' || /(^|[:_])elicitation/i.test(item?.toolName ?? '');
  const pending = session => (Array.isArray(session?.pendingToolPermissions) ? session.pendingToolPermissions : [])
    .filter(item => item && typeof item === 'object' && typeof item.requestId === 'string');
  function describe(item) {
    const list = questions(item);
    if (list) return lib.describe({ requestId: item.requestId, current: current(item), kind: 'input', questions: list });
    return lib.describe({ requestId: item.requestId, current: current(item), kind: asks(item) ? 'input' : 'approval',
      title: item.title ?? item.description ?? item.toolName, detail: lib.explain({ ...lib.pick(item, KEYS.filter(key => key !== 'requestId' && key !== 'input')) }) + '\n\n— input —\n' + (item.input && typeof item.input === 'object' ? lib.explain(item.input) : lib.explain({ input: item.input ?? null })),
      unsupported: asks(item) ? 'unknown_shape' : undefined });
  }
  // call(method, args) runs one LocalSessions method. Runs in Claude's main process.
  async function answer({ call, gate, wait }, { threadId, requestId, digest, answer: given, proof, requireProof }) {
    const find = async () => {
      const session = await call('getSession', [threadId]);
      if (!session) throw lib.fail('THREAD_NOT_FOUND', 'Claude session not found', 404);
      return pending(session).find(item => item.requestId === requestId);
    };
    const item = await find(), list = questions(item);
    gate.authorize({ app: 'claude', threadId, requestId, current: item && current(item), digest, answer: given, proof, needsProof: requireProof === true || !list });
    if (!describe(item).answerable) throw lib.fail('ANSWER_UNSUPPORTED', 'Answer this request in Claude itself', 501);
    let args;
    if (list) {
      const answers = {};
      for (const row of lib.checkAnswers(list, given)) answers[list.find(question => question.id === row.id).question] = [...row.selected, ...(row.text ? [row.text] : [])].join(', ');
      args = [requestId, 'once', { ...item.input, answers }];
    } else args = [requestId, lib.checkDecision(given) === 'allow' ? 'once' : 'deny'];
    try { await call('respondToToolPermission', args); } catch (error) { throw lib.unknown(error); }
    return lib.confirmGone(async () => !(await find()), wait);
  }
  return { pending, describe, questions, answer };
};
