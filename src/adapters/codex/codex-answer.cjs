// Reads and answers the requests a Codex chat waits on, through the conversation manager's own
// reply methods. lib is answer-gate.cjs, handed in because this file also runs from the flat
// helper package inside the Codex desktop.
module.exports = lib => {
  const APPROVALS = { 'item/commandExecution/requestApproval': 'replyWithCommandExecutionApprovalDecision',
    'item/fileChange/requestApproval': 'replyWithFileChangeApprovalDecision',
    'item/permissions/requestApproval': 'replyWithPermissionsRequestApprovalResponse' };
  const INPUT = 'item/tool/requestUserInput';
  const key = id => typeof id + ':' + id;
  // A file approval names only its item; the change itself is in the conversation. Without it
  // the person would confirm something they were not shown.
  function change(conversation, itemId) {
    for (const turn of [...(conversation?.turns ?? [])].reverse()) {
      const item = (Array.isArray(turn?.items) ? turn.items : []).find(row => row?.id === itemId);
      if (item) return item.changes ?? null;
    }
    return null;
  }
  function current(conversation, request) {
    const value = { id: request.id, method: request.method, params: request.params };
    if (request.method === 'item/fileChange/requestApproval') value.changes = change(conversation, request.params?.itemId);
    return value;
  }
  function questions(request) {
    const list = request.method === INPUT ? request.params?.questions : null;
    if (!Array.isArray(list) || !list.length || new Set(list.map(question => question?.id)).size !== list.length) return null;
    // A secret belongs in the app's own field, not in a relayed answer.
    if (!list.every(question => typeof question?.id === 'string' && question.id && typeof question.question === 'string' && !question.isSecret &&
      (question.options === null || question.options === undefined || Array.isArray(question.options)) && (question.options ?? []).every(option => typeof option?.label === 'string' && option.label))) return null;
    return list.map(question => ({ id: question.id, header: question.header ?? null, question: question.question, multiSelect: false,
      allowText: question.isOther === true || !question.options?.length,
      options: (question.options ?? []).map(option => ({ label: option.label, description: option.description ?? null })) }));
  }
  function describe(conversation, request) {
    const value = current(conversation, request), list = questions(request), approval = Object.hasOwn(APPROVALS, request.method);
    if (list) return lib.describe({ requestId: key(request.id), current: value, kind: 'input', questions: list });
    const { reason, threadId: _thread, turnId: _turn, itemId: _item, ...rest } = request.params ?? {};
    const params = request.params ?? {};
    const missing = { 'item/fileChange/requestApproval': !value.changes, 'item/commandExecution/requestApproval': !params.command?.length, 'item/permissions/requestApproval': !params.permissions }[request.method];
    return lib.describe({ requestId: key(request.id), current: value, kind: approval ? 'approval' : 'input',
      title: reason ?? { 'item/commandExecution/requestApproval': 'Run a command', 'item/fileChange/requestApproval': 'Change files', 'item/permissions/requestApproval': 'Grant permissions' }[request.method] ?? null,
      detail: lib.explain({ reason, ...rest, ...(value.changes ? { changes: value.changes } : {}) }),
      unsupported: approval ? (missing ? 'incomplete' : undefined) : 'unknown_shape' });
  }
  const waiting = conversation => (Array.isArray(conversation?.requests) ? conversation.requests : []).filter(request => request?.id !== undefined && typeof request.method === 'string');
  async function read(manager, threadId) {
    const conversation = await manager.getConversation(threadId);
    return { requests: waiting(conversation).map(request => describe(conversation, request)), loaded: !!conversation };
  }
  async function answer({ manager, gate, wait }, { threadId, requestId, digest, answer: given, proof, requireProof }) {
    const find = async () => { const conversation = await manager.getConversation(threadId); return { conversation, request: waiting(conversation).find(row => key(row.id) === requestId) }; };
    const { conversation, request } = await find(), list = request && questions(request);
    gate.authorize({ app: 'codex', threadId, requestId, current: request && current(conversation, request), digest, answer: given, proof, needsProof: requireProof === true || !list });
    if (!describe(conversation, request).answerable) throw lib.fail('ANSWER_UNSUPPORTED', 'Answer this request in Codex itself', 501);
    let method, response;
    if (list) {
      method = 'replyWithUserInputResponse';
      response = { answers: Object.fromEntries(lib.checkAnswers(list, given).map(row => [row.id, { answers: [...row.selected, ...(row.text ? [row.text] : [])] }])) };
    } else {
      const allow = lib.checkDecision(given) === 'allow';
      method = APPROVALS[request.method];
      response = request.method === 'item/permissions/requestApproval' ? { permissions: allow ? request.params.permissions : {}, scope: 'turn' } : allow ? 'accept' : 'decline';
    }
    if (typeof manager.reply !== 'function') throw lib.fail('ANSWER_UNSUPPORTED', 'This Codex connection cannot answer requests', 501);
    try { await manager.reply(method, threadId, request.id, response); } catch (error) { if (error.dispatchNotStarted) throw error; throw lib.unknown(error); }
    return lib.confirmGone(async () => !(await find()).request, wait);
  }
  return { read, answer };
};
