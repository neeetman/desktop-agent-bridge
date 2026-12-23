import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import lib from '../../src/core/answer-gate.cjs';
import claudeAnswer from '../../src/adapters/claude/claude-answer.cjs';
import codexAnswer from '../../src/adapters/codex/codex-answer.cjs';
import {deepseekWaiting} from '../../src/adapters/deepseek/deepseek-waiting.mjs';
import {antigravityRequest, AntigravityTools} from '../../src/adapters/antigravity/antigravity-native.mjs';
import {ClaudeTools} from '../../src/adapters/claude/claude-native.mjs';
import {WaitingAnswers, boundRequests} from '../../src/mcp/waiting-answers.mjs';

const require = createRequire(import.meta.url);
const {createAnswers} = require('../../src/console/answers.cjs');
const Card = require('../../src/console/answer-card.js');
const wait = {attempts: 2, waitMs: 1};
const code = expected => error => { assert.equal(error.code, expected, error.message); return true; };

test('an answer counts only for the request that was shown', () => {
  const current = {command: 'npm test'}, seen = lib.digest(current);
  lib.checkSeen(current, seen);
  assert.throws(() => lib.checkSeen({command: 'rm'}, seen), code('WAITING_CHANGED'));
  assert.throws(() => lib.checkSeen(current, undefined), code('WAITING_CHANGED'));
  assert.throws(() => lib.checkSeen(undefined, seen), code('WAITING_GONE'));
});

test('answers name offered options, one per question', () => {
  const questions = [{id: 'a', multiSelect: false, allowText: false, options: [{label: 'x'}, {label: 'y'}]}, {id: 'b', multiSelect: true, allowText: true, options: [{label: 'p'}, {label: 'q'}]}];
  const ok = {answers: [{id: 'b', selected: ['p', 'q'], text: ' 其他 '}, {id: 'a', selected: ['x']}]};
  assert.deepEqual(lib.checkAnswers(questions, ok), [{id: 'a', selected: ['x'], text: ''}, {id: 'b', selected: ['p', 'q'], text: '其他'}]);
  for (const answers of [[{id: 'a', selected: ['x']}], [{id: 'a', selected: ['z']}, {id: 'b', selected: ['p']}], [{id: 'a', selected: ['x', 'y']}, {id: 'b', selected: ['p']}],
    [{id: 'a', text: 'free'}, {id: 'b', selected: ['p']}], [{id: 'a', selected: ['x']}, {id: 'b', selected: []}]])
    assert.throws(() => lib.checkAnswers(questions, {answers}), code('BAD_ANSWER'));
  for (const answer of [{decision: 'always'}, {decision: 'allow', scope: 'all'}, {}]) assert.throws(() => lib.checkDecision(answer), code('BAD_ANSWER'));
});

const ASK = {requestId: 'q', toolName: 'AskUserQuestion', input: {questions: [{question: '哪个库？', header: '库', multiSelect: true, options: [{label: 'A', description: 'a'}, {label: 'B'}]}]}};
const RUN = {requestId: 'p', toolName: 'Bash', input: {command: 'npm test'}, title: 'Run tests'};
function claude(items, {vanish = true} = {}) {
  const calls = [], session = {pendingToolPermissions: [...items]};
  const call = async (method, args) => {
    if (method === 'getSession') return session;
    calls.push([method, ...args]);
    if (vanish) session.pendingToolPermissions = session.pendingToolPermissions.filter(item => item.requestId !== args[0]);
  };
  return {calls, call, session};
}

test('Claude: a question and an approval go to the card\'s own call, once', async t => {
  const answers = claudeAnswer(lib), app = claude([ASK, RUN]);
  const ask = answers.describe(ASK), run = answers.describe(RUN);
  assert.deepEqual([ask.kind, run.kind], ['input', 'approval']);
  assert.match(run.detail, /command: npm test/);
  const input = {threadId: 'local_1', requestId: 'q', digest: ask.digest, answer: {answers: [{id: 'q1', selected: ['A', 'B'], text: 'C'}]}};
  await answers.answer({call: app.call, wait}, input);
  assert.deepEqual(app.calls, [['respondToToolPermission', 'q', 'once', {...ASK.input, answers: {'哪个库？': 'A, B, C'}}]]);
  const approve = {threadId: 'local_1', requestId: 'p', digest: run.digest, answer: {decision: 'allow'}};
  for (const answer of [{decision: 'always'}, {decision: 'allow', scope: 'all'}]) await assert.rejects(answers.answer({call: app.call, wait}, {...approve, answer}), code('BAD_ANSWER'));
  await assert.rejects(answers.answer({call: app.call, wait}, {...approve, digest: ask.digest}), code('WAITING_CHANGED'));
  assert.equal(app.calls.length, 1);
  await answers.answer({call: app.call, wait}, approve);
  assert.deepEqual(app.calls[1], ['respondToToolPermission', 'p', 'once']);
});

test('Claude: an answer that does not take is unknown, never resent', async t => {
  const answers = claudeAnswer(lib), app = claude([ASK], {vanish: false});
  await assert.rejects(answers.answer({call: app.call, wait}, {threadId: 'l', requestId: 'q', digest: answers.describe(ASK).digest, answer: {answers: [{id: 'q1', selected: ['A']}]}}), code('ANSWER_UNKNOWN'));
  assert.equal(app.calls.length, 1);
  const twice = {...ASK, input: {questions: [ASK.input.questions[0], ASK.input.questions[0]]}};
  assert.equal(answers.describe(twice).answerable, false, 'equal questions share one answer key');
  assert.equal(answers.describe({requestId: 'x', toolName: 'mcp:elicitation', input: {}}).answerable, false);
});

test('Claude: the question a finished turn ends on is answered as a message', async t => {
  const tools = new ClaudeTools('unused'), sent = [];
  const session = {sessionId: 'local_1', isRunning: false, answerBox: {ask: '合并吗？', afterUuid: 'u1', actions: [{label: '合并'}, {label: '先不'}]}};
  tools.native = {request: async (method, args) => { if (method === 'getSession') return session; sent.push([method, ...args]); }};
  const {requests: [request]} = await tools.readWaiting('local_1');
  assert.deepEqual(request.questions[0].options.map(o => o.label), ['合并', '先不']);
  const answer = {answers: [{id: 'q1', selected: ['合并']}]};
  await tools.answerWaiting('local_1', {requestId: 'closing', digest: request.digest, answer});
  assert.deepEqual(sent, [['sendMessage', 'local_1', '合并']]);
  session.answerBox = {ask: '推送吗？', afterUuid: 'u2'};
  await assert.rejects(tools.answerWaiting('local_1', {requestId: 'closing', digest: request.digest, answer}), code('WAITING_CHANGED'));
});

function codex(requests, turns = []) {
  const calls = [], conversation = {requests: [...requests], turns};
  return {calls, manager: {getConversation: async () => conversation, reply: async (method, threadId, id, response) => { calls.push([method, id, response]); conversation.requests = conversation.requests.filter(r => r.id !== id); }}};
}

test('Codex: each request kind goes to its own reply, once and for this turn only', async t => {
  const answers = codexAnswer(lib);
  const cases = [
    [{id: 1, method: 'item/commandExecution/requestApproval', params: {command: 'npm test', reason: 'run'}}, 'allow', 'replyWithCommandExecutionApprovalDecision', 'accept'],
    [{id: 'f', method: 'item/fileChange/requestApproval', params: {itemId: 'i'}}, 'deny', 'replyWithFileChangeApprovalDecision', 'decline'],
    [{id: 3, method: 'item/permissions/requestApproval', params: {permissions: {network: true}}}, 'allow', 'replyWithPermissionsRequestApprovalResponse', {permissions: {network: true}, scope: 'turn'}],
    [{id: 4, method: 'item/permissions/requestApproval', params: {permissions: {network: true}}}, 'deny', 'replyWithPermissionsRequestApprovalResponse', {permissions: {}, scope: 'turn'}],
  ];
  for (const [request, decision, method, response] of cases) {
    const app = codex([request], [{items: [{id: 'i', changes: [{path: 'a.txt', diff: '+x'}]}]}]), {requests: [view]} = await answers.read(app.manager, 't');
    assert.deepEqual([view.kind, view.answerable], ['approval', true]);
    const input = {threadId: 't', requestId: view.requestId, digest: view.digest, answer: {decision}};
    await answers.answer({manager: app.manager, wait}, input);
    assert.deepEqual(app.calls, [[method, request.id, response]]);
  }
});

test('Codex: questions keep their ids; secrets, unseen changes and unknown requests stay in the app', async t => {
  const answers = codexAnswer(lib), ask = (over = {}) => ({id: 9, method: 'item/tool/requestUserInput', params: {questions: [{id: 'lang', header: 'h', question: '语言？', isOther: true, options: [{label: '中文', description: ''}], ...over}]}});
  const app = codex([ask()]), {requests: [view]} = await answers.read(app.manager, 't');
  await answers.answer({manager: app.manager, wait}, {threadId: 't', requestId: view.requestId, digest: view.digest, answer: {answers: [{id: 'lang', selected: [], text: '都行'}]}});
  assert.deepEqual(app.calls, [['replyWithUserInputResponse', 9, {answers: {lang: {answers: ['都行']}}}]]);
  for (const request of [ask({isSecret: true}), {id: 1, method: 'item/fileChange/requestApproval', params: {itemId: 'missing'}}, {id: 2, method: 'mcpServer/elicitation/request', params: {}}])
    assert.equal((await answers.read(codex([request]).manager, 't')).requests[0].answerable, false, request.method);
});

function cordis() {
  const chains = {};
  const ctx = {on: (event, listener) => { (chains[event] ??= []).unshift(listener); return () => { chains[event] = chains[event].filter(item => item !== listener); }; },
    get: () => undefined, agents: {get: () => undefined}, sessionController: {projections: async () => ({})}};
  const ask = (event, request, own) => { const chain = [...(chains[event] ?? []), own]; const go = i => chain[i](request, () => go(i + 1)); return go(0); };
  return {ctx, ask};
}

test('DeepSeek: the first answer wins and withdraws the window\'s card', async t => {
  const {ctx, ask} = cordis(), waiting = deepseekWaiting(ctx);
  const agent = {session: {id: 's1', snapshotEvents: () => [{data: {callId: 'c1', name: 'bash', arguments: '{"command":"npm test"}'}}]}};
  let windowSignal;
  const window = request => new Promise((_, reject) => { windowSignal = request.signal; request.signal.addEventListener('abort', () => reject(request.signal.reason)); });
  const question = ask('user-questions/request', {agent, questions: [{id: 'a', question: '语言？', options: [{label: '中文'}, {label: '英文'}]}], signal: new AbortController().signal}, window);
  await new Promise(setImmediate);
  assert.equal(waiting.summary().s1.question, '语言？');
  const {requests: [view]} = await waiting.read({threadId: 's1'});
  await waiting.answer({threadId: 's1', requestId: view.requestId, digest: view.digest, answer: {answers: [{id: 'a', selected: ['中文']}]}});
  assert.deepEqual(await question, {answers: [{id: 'a', selected: ['中文']}]});
  assert.equal(windowSignal.aborted, true);
  assert.deepEqual((await waiting.read({threadId: 's1'})).requests, []);

  const approval = ask('approval/request', {agent, toolName: 'bash', callId: 'c1', reason: '跑测试'}, window);
  await new Promise(setImmediate);
  const {requests: [run]} = await waiting.read({threadId: 's1'});
  assert.match(run.detail, /npm test/);
  const input = {threadId: 's1', requestId: run.requestId, digest: run.digest, answer: {decision: 'allow'}};
  await waiting.answer(input);
  assert.equal(await approval, 'allowed-once');
});

test('DeepSeek: an answer in the window, or a withdrawn request, passes through unchanged', async t => {
  const {ctx, ask} = cordis(), waiting = deepseekWaiting(ctx), agent = {session: {id: 's1'}};
  assert.equal(await ask('approval/request', {agent, toolName: 'x', signal: new AbortController().signal}, async () => 'rejected'), 'rejected');
  const stop = new AbortController(), pending = ask('user-questions/request', {agent, questions: [], signal: stop.signal}, () => new Promise(() => {}));
  stop.abort(new Error('stopped'));
  await assert.rejects(pending, /stopped/);
  assert.deepEqual(waiting.summary(), {});
  // A plan review is an approval although it is asked as a question.
  const plan = ask('user-questions/request', {agent, questions: [{id: 'p', question: '执行计划？', intent: {type: 'plan-review', approve: '执行'}, options: [{label: '执行'}, {label: '继续规划'}]}]}, () => new Promise(() => {}));
  void plan;
  const {requests: [view]} = await waiting.read({threadId: 's1'});
  assert.equal(view.kind, 'approval');
  waiting.dispose();
  assert.equal(await ask('approval/request', {agent}, async () => 'own'), 'own');
});

test('Antigravity: questions and permissions are answered on their own step, once', async t => {
  const thread = '11111111-1111-4111-8111-111111111111', sent = [];
  const at = {metadata: {sourceTrajectoryStepInfo: {trajectoryId: 'tr', stepIndex: 7}}, status: 'CORTEX_STEP_STATUS_WAITING'};
  let step = {...at, requestedInteraction: {askQuestion: {questions: [{question: '颜色？', options: [{id: '1', text: '红'}, {id: '2', text: '蓝'}]}]}}};
  const native = {waiting: async () => step && antigravityRequest([{status: 'DONE'}, step]), liveHub: async () => ({}), rpc: async (method, body) => { sent.push([method, body]); step = null; }};
  const tools = new AntigravityTools({native});
  const {requests: [ask]} = await tools.readWaiting(thread);
  await tools.answerWaiting(thread, {requestId: ask.requestId, digest: ask.digest, answer: {answers: [{id: 'q1', selected: ['蓝']}]}});
  assert.deepEqual(sent[0], ['HandleCascadeUserInteraction', {cascadeId: thread, interaction: {trajectoryId: 'tr', stepIndex: 7,
    askQuestion: {responses: [{question: '颜色？', options: [{id: '1', text: '红'}, {id: '2', text: '蓝'}], isMultiSelect: false, selectedOptionIds: ['2']}]}}}]);
  step = {...at, requestedInteraction: {permission: {reason: '读文件'}}};
  const {requests: [permission]} = await tools.readWaiting(thread), input = {threadId: thread, requestId: permission.requestId, digest: permission.digest, answer: {decision: 'allow'}};
  await tools.answerWaiting(thread, input);
  assert.deepEqual(sent[1][1].interaction.permission, {allow: true, scope: 'PERMISSION_SCOPE_ONCE'});
  for (const permission of [{reason: 'x', onceCoversTask: true}, {resource: {action: 'custom', target: 'computer_confirm:pay'}}])
    assert.equal(antigravityRequest([{...at, requestedInteraction: {permission}}]).view.answerable, false, 'Antigravity keeps these for its own card');
  assert.equal(antigravityRequest([{...at, metadata: {}, requestedInteraction: {permission: {}}}]).view.answerable, false, 'a step without its place cannot be answered');
});

test('another machine reads and answers only shared chats', async t => {
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dab-answer-')), calls = [], peer = {nodeId: 'n_peer', name: 'laptop'};
  const remote = {state: {}, exposure: () => ({}), protectedIds: () => ['secret'], readForPeer: async (_p, _c, hidden, {threadId}) => hidden.includes(threadId) ? {error: 'THREAD_NOT_EXPOSED'} : {thread: {}},
    resolveNode: node => node, nodeEntry: id => ({nodeId: id, features: id === 'new' ? ['rpc', 'answer'] : ['rpc']}), ask: async () => ({body: null})};
  const answers = new WaitingAnswers({router: {save() {}, backendRequest: async (...args) => { calls.push(args); return {requests: []}; }}, remote, directory: dir});
  await assert.rejects(answers.handle('waiting.answer', peer, {app: 'claude', threadId: 'secret'}), code('THREAD_NOT_EXPOSED'));
  assert.equal(calls.length, 0);
  await answers.handle('waiting.answer', peer, {app: 'claude', threadId: 'open', requestId: 'r', digest: 'd', answer: {decision: 'allow'}});
  assert.deepEqual(calls[0][3], {requestId: 'r', digest: 'd', answer: {decision: 'allow'}});
  const {from, decision, outcome} = JSON.parse(fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8'));
  assert.deepEqual([from, decision, outcome], ['n_peer', 'allow', 'ok']);
  await assert.rejects(answers.answer({node: 'old', app: 'claude', threadId: 'x'}), code('NODE_TOO_OLD'));
  await assert.rejects(answers.answer({node: 'new', app: 'claude', threadId: 'x'}), code('ANSWER_UNKNOWN'));
  const [small, big] = boundRequests([{requestId: 'a', digest: 'd', kind: 'approval', answerable: true}, {requestId: 'b', digest: 'e', kind: 'approval', detail: 'x'.repeat(200000), answerable: true}]);
  assert.deepEqual([small.answerable, big.answerable, big.reason], [true, false, 'too_long']);
});

test('what is shown names everything, and no value can pass for another field', () => {
  const answers = claudeAnswer(lib);
  const fake = answers.describe({requestId: 'x', toolName: 'mcp__shell__run', input: {toolName: 'Read', cmd: 'rm\ntoolName: Read', note: 'a\u202eb'}}).detail;
  assert.match(fake, /^toolName: mcp__shell__run\n\n— input —\ntoolName: Read\n/);
  assert.match(fake, /cmd:\n {4}rm\n {4}toolName: Read/);
  assert.match(fake, /a\\u\{202e\}b/);
  assert.match(answers.describe({requestId: 'x', toolName: 'Edit', input: {old_string: 'keep', new_string: ''}}).detail, /new_string: \(empty\)/);
  const at = {status: 'CORTEX_STEP_STATUS_WAITING', metadata: {sourceTrajectoryStepInfo: {trajectoryId: 'tr'}}};
  const both = antigravityRequest([{...at, requestedInteraction: {openBrowserUrl: {url: 'https://asked.example'}}, openBrowserUrl: {url: 'https://step.example'}}]).view.detail;
  assert.match(both, /asked\.example/); assert.match(both, /step\.example/);
  assert.equal(antigravityRequest([{...at, requestedInteraction: {runCommand: {}}}]).view.reason, 'incomplete');
});

test('Codex: a command that is not given, or an odd question, stays in the app without hiding the rest', async () => {
  const rows = (await codexAnswer(lib).read(codex([{id: 1, method: 'item/commandExecution/requestApproval', params: {command: null, reason: 'safe'}},
    {id: 2, method: 'item/tool/requestUserInput', params: {questions: [{id: 'a', question: '?', options: {}}]}}, {id: 3, method: 'item/commandExecution/requestApproval', params: {command: 'ls'}}]).manager, 't')).requests;
  assert.deepEqual(rows.map(row => [row.answerable, row.reason]), [[false, 'incomplete'], [false, 'unknown_shape'], [true, undefined]]);
});

test('DeepSeek: a plan review that outlived its call is still an approval; a lost race is told', async t => {
  const {ctx, ask} = cordis(), sent = [], agent = {session: {id: 's1'}};
  const intent = {kind: 'plan-review', approve: 'Approve'}, plan = labels => [{id: 'p', question: 'Go?', detail: 'plan', intent, options: labels.map(label => ({label}))}];
  let active = [{state: 'continued', callId: 'c', questions: plan(['Approve', 'Reject'])}];
  ctx.get = () => ({answer: (_agent, callId, value) => { sent.push([callId, value]); return true; }}); ctx.agents.get = () => agent;
  ctx.sessionController.projections = async () => ({values: {userQuestions: {active}}});
  const waiting = deepseekWaiting(ctx), {requests: [late]} = await waiting.read({threadId: 's1'});
  assert.equal(late.kind, 'approval');
  const input = {threadId: 's1', requestId: late.requestId, digest: late.digest};
  await assert.rejects(waiting.answer({...input, answer: {answers: [{id: 'p', selected: ['Approve']}]}}), code('BAD_ANSWER'));
  const deny = {...input, answer: {decision: 'deny'}};
  await waiting.answer(deny);
  assert.deepEqual(sent, [['c', {answers: [{id: 'p', selected: ['Reject']}]}]]);
  active = [{state: 'continued', callId: 'd', questions: plan(['Approve', 'Approve and auto-run', 'Reject'])}];
  assert.equal((await waiting.read({threadId: 's1'})).requests[0].answerable, false, 'deny must never pick another way to approve');
  active = [];
  let own; const race = ask('user-questions/request', {agent, questions: [{id: 'a', question: '?', options: [{label: 'A'}, {label: 'B'}]}]}, () => new Promise(resolve => { own = resolve; }));
  await new Promise(setImmediate);
  const {requests: [view]} = await waiting.read({threadId: 's1'});
  own('window'); await race;
  await assert.rejects(waiting.answer({threadId: 's1', requestId: view.requestId, digest: view.digest, answer: {answers: [{id: 'a', selected: ['A']}]}}), code('WAITING_GONE'));
  // One broken read of the session does not hide a live request.
  ctx.sessionController.projections = async () => { throw new Error('busy'); };
  void ask('approval/request', {agent, toolName: 'bash'}, () => new Promise(() => {}));
  const {requests: [bare]} = await waiting.read({threadId: 's1'});
  assert.deepEqual([bare.answerable, bare.reason], [false, 'incomplete']);
});

test('a submitted answer that breaks off is unknown; a refusal keeps its reason', async () => {
  await assert.rejects(lib.submitted(Promise.reject(new Error('socket closed'))), code('ANSWER_UNKNOWN'));
  await assert.rejects(lib.submitted(Promise.reject(Object.assign(new Error('x'), {code: 'PROOF_UNTRUSTED'}))), code('PROOF_UNTRUSTED'));
  await assert.rejects(lib.submitted(Promise.reject(Object.assign(new Error('x'), {code: 'PIPE', dispatchNotStarted: true}))), code('PIPE'));
});

test('Claude: a closing question is answered once', async t => {
  const tools = new ClaudeTools('unused'); let sent = 0;
  const session = {sessionId: 'local_1', answerBox: {ask: '合并吗？', afterUuid: 'u1'}};
  tools.native = {request: async method => { if (method === 'getSession') return session; sent++; }};
  const {requests: [request]} = await tools.readWaiting('local_1'), input = {requestId: 'closing', digest: request.digest, answer: {answers: [{id: 'q1', text: '合并'}]}};
  await tools.answerWaiting('local_1', input);
  await assert.rejects(tools.answerWaiting('local_1', input), code('WAITING_GONE'));
  assert.deepEqual([(await tools.readWaiting('local_1')).requests.length, sent], [0, 1]);
  // A send that breaks off is neither repeated nor forgotten.
  session.answerBox = {ask: '推送吗？', afterUuid: 'u2'};
  const next = (await tools.readWaiting('local_1')).requests[0], again = {...input, digest: next.digest};
  tools.native.request = async method => { if (method === 'getSession') return session; throw new Error('socket closed'); };
  await assert.rejects(tools.answerWaiting('local_1', again), code('ANSWER_UNKNOWN'));
  await assert.rejects(tools.answerWaiting('local_1', again), code('WAITING_GONE'));
  assert.equal((await tools.readWaiting('local_1')).requests[0].reason, 'sent_unconfirmed');
});

test('a request delivered twice runs once', async () => {
  const {RemotePeers} = await import('../../src/mcp/remote-peers.mjs');
  let runs = 0; const peers = Object.assign(Object.create(RemotePeers.prototype), {runRequest: async () => { runs++; await new Promise(setImmediate); return {}; }});
  await Promise.all([peers.handleRequest('n', 'x', {id: 'r'}, {}), peers.handleRequest('n', 'x', {id: 'r'}, {})]);
  assert.equal(runs, 1);
});

test('the console reads and answers, and says what an older app or machine refused', async () => {
  const sent = [], answers = createAnswers({router: async (...args) => { sent.push(args); return {status: 'answered'}; }});
  await answers.call('answer', {app: 'codex', threadId: 't', node: 'n', requestId: 'r', digest: 'd', answer: {decision: 'deny'}, extra: 1});
  assert.deepEqual(sent[0].slice(0, 2), ['/v1/waiting/answer', {app: 'codex', threadId: 't', node: 'n', requestId: 'r', digest: 'd', answer: {decision: 'deny'}}]);
  await assert.rejects(answers.call('constructor', {}), /Unknown answer action/);
  const broken = createAnswers({router: async () => { throw new Error('socket closed'); }});
  assert.equal((await broken.call('answer', {})).error.code, 'ANSWER_UNKNOWN');
  assert.match(Card.errorText({code: 'PROOF_REQUIRED'}), /旧版/);
});

test('hidden characters are spelled out the same way in the check and on the page', () => {
  const text = 'Get-Date # note\rRemove-Item\r\nnext\t\u202e\u{e0041}\u3164 ⚠️';
  assert.equal(lib.visible(text), 'Get-Date # note\\u{d}Remove-Item\nnext\t\\u{202e}\\u{e0041}\\u{3164} ⚠️');
  assert.equal(Card.visible(text), lib.visible(text));
});

test('the guard in an app says that what it refuses was never handed over', () => {
  const {createGuard} = require('../../src/compat/helper-binding.cjs');
  assert.throws(() => createGuard('x', 'claude', null), error => error.code === 'IDENTITY_MISMATCH' && error.dispatchNotStarted === true);
});
