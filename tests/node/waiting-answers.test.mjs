import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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

// A software passkey that signs what a browser and Windows Hello would.
function passkey(name = 'desk') {
  const {publicKey, privateKey} = crypto.generateKeyPairSync('ec', {namedCurve: 'P-256'});
  const rpId = 'tauri.localhost', origin = 'http://tauri.localhost', credentialId = crypto.randomBytes(16).toString('base64url');
  const approver = {id: 'a-' + name, name, rpId, origins: [origin], credentialId, publicKey: publicKey.export({format: 'der', type: 'spki'}).toString('base64url'), alg: -7};
  const sign = (statement, {flags = 5, origin: from = origin, issuedAt = Date.now(), life = 60000, type = 'webauthn.get'} = {}) => {
    const part = {nonce: crypto.randomBytes(24).toString('base64url'), issuedAt, expiresAt: issuedAt + life};
    const client = Buffer.from(JSON.stringify({type, challenge: lib.challenge(statement, part), origin: from, crossOrigin: false}));
    const auth = Buffer.concat([crypto.createHash('sha256').update(rpId).digest(), Buffer.from([flags, 0, 0, 0, 1])]);
    const signature = crypto.sign('sha256', Buffer.concat([auth, crypto.createHash('sha256').update(client).digest()]), privateKey);
    return {...part, assertion: {credentialId, authenticatorData: auth.toString('base64url'), clientDataJSON: client.toString('base64url'), signature: signature.toString('base64url')}};
  };
  return {approver, sign};
}
function trusted(t, ...keys) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dab-answer-')), file = path.join(dir, 'approvers.json');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  if (keys.length) fs.writeFileSync(file, JSON.stringify({version: 1, approvers: keys.map(key => ({...key.approver, local: true}))}));
  return {file, dir, gate: lib.createGate(file)};
}

test('a confirmation holds for one request, one answer and one use', t => {
  const key = passkey(), {gate} = trusted(t, key), current = {command: 'npm test'};
  const base = {app: 'codex', threadId: 't', requestId: 'r', digest: lib.digest(current), answer: {decision: 'allow'}};
  const run = (proof, change = {}) => gate.authorize({...base, current, needsProof: true, proof, ...change});
  const proof = key.sign(lib.answerStatement(base));
  assert.throws(() => run(undefined), code('PROOF_REQUIRED'));
  assert.throws(() => run(proof, {answer: {decision: 'deny'}}), code('PROOF_INVALID'));
  assert.throws(() => run(proof, {threadId: 'other'}), code('PROOF_INVALID'));
  assert.throws(() => run(proof, {current: {command: 'rm'}}), code('WAITING_CHANGED'));
  assert.throws(() => run(proof, {current: undefined}), code('WAITING_GONE'));
  assert.equal(run(proof).name, 'desk');
  assert.throws(() => run(proof), code('PROOF_USED'));
  for (const [options, expected] of [[{flags: 1}, 'PROOF_INVALID'], [{origin: 'https://evil.example'}, 'PROOF_INVALID'], [{type: 'webauthn.create'}, 'PROOF_INVALID'],
    [{issuedAt: Date.now() - 600000}, 'PROOF_EXPIRED'], [{issuedAt: Date.now() + 600000}, 'PROOF_INVALID'], [{life: 3600000}, 'PROOF_INVALID']])
    assert.throws(() => run(key.sign(lib.answerStatement(base), options)), code(expected), JSON.stringify(options));
  assert.throws(() => run(passkey('stranger').sign(lib.answerStatement(base))), code('PROOF_UNTRUSTED'));
  const tampered = key.sign(lib.answerStatement(base)); tampered.assertion.signature = proof.assertion.signature;
  assert.throws(() => run(tampered), code('PROOF_INVALID'));
});

test('an unreadable list of passkeys trusts nobody', t => {
  const {gate, file} = trusted(t), key = passkey(), base = {app: 'codex', threadId: 't', requestId: 'r', digest: lib.digest({}), answer: {decision: 'allow'}};
  assert.throws(() => gate.authorize({...base, current: {}, needsProof: true, proof: key.sign(lib.answerStatement(base))}), code('PROOF_UNTRUSTED'));
  fs.writeFileSync(file, '{');
  assert.throws(() => gate.authorize({...base, current: {}, needsProof: true, proof: key.sign(lib.answerStatement(base))}), code('APPROVERS_UNREADABLE'));
});

test('the page and the check write the same text for a statement', () => {
  const w = {app: 'claude', threadId: 'local_1'}, request = {requestId: 'r', digest: 'd'}, answer = {answers: [{id: 'q1', selected: ['甲"'], text: 'a\n\u2028b'}]};
  assert.equal(Card.canonical(Card.answerStatement(w, request, answer)), lib.canonical(lib.answerStatement({...w, ...request, answer})));
  const {approver} = passkey();
  assert.equal(Card.canonical(Card.approverStatement(approver)), lib.canonical(lib.approverStatement(approver)));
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

test('Claude: a local question is answered by a click, an approval and a remote answer need the passkey', async t => {
  const answers = claudeAnswer(lib), key = passkey(), {gate} = trusted(t, key), app = claude([ASK, RUN]);
  const ask = answers.describe(ASK), run = answers.describe(RUN);
  assert.deepEqual([ask.kind, ask.proof, run.kind, run.proof], ['input', false, 'approval', true]);
  assert.match(run.detail, /command: npm test/);
  const input = {threadId: 'local_1', requestId: 'q', digest: ask.digest, answer: {answers: [{id: 'q1', selected: ['A', 'B'], text: 'C'}]}};
  await assert.rejects(answers.answer({call: app.call, gate, wait}, {...input, requireProof: true}), code('PROOF_REQUIRED'));
  await answers.answer({call: app.call, gate, wait}, input);
  assert.deepEqual(app.calls, [['respondToToolPermission', 'q', 'once', {...ASK.input, answers: {'哪个库？': 'A, B, C'}}]]);
  const approve = {threadId: 'local_1', requestId: 'p', digest: run.digest, answer: {decision: 'allow'}};
  // The caller cannot declare an approval to be a mere question.
  await assert.rejects(answers.answer({call: app.call, gate, wait}, {...approve, requireProof: false}), code('PROOF_REQUIRED'));
  await answers.answer({call: app.call, gate, wait}, {...approve, proof: key.sign(lib.answerStatement({app: 'claude', ...approve}))});
  assert.deepEqual(app.calls[1], ['respondToToolPermission', 'p', 'once']);
});

test('Claude: an answer that does not take is unknown, never resent', async t => {
  const answers = claudeAnswer(lib), {gate} = trusted(t), app = claude([ASK], {vanish: false});
  await assert.rejects(answers.answer({call: app.call, gate, wait}, {threadId: 'l', requestId: 'q', digest: answers.describe(ASK).digest, answer: {answers: [{id: 'q1', selected: ['A']}]}}), code('ANSWER_UNKNOWN'));
  assert.equal(app.calls.length, 1);
  const twice = {...ASK, input: {questions: [ASK.input.questions[0], ASK.input.questions[0]]}};
  assert.equal(answers.describe(twice).answerable, false, 'equal questions share one answer key');
  assert.equal(answers.describe({requestId: 'x', toolName: 'mcp:elicitation', input: {}}).answerable, false);
});

test('Claude: the question a finished turn ends on is answered as a message', async t => {
  const {file} = trusted(t), tools = new ClaudeTools('unused', {approversFile: file}), sent = [];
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
  const answers = codexAnswer(lib), key = passkey(), {gate} = trusted(t, key);
  const cases = [
    [{id: 1, method: 'item/commandExecution/requestApproval', params: {command: 'npm test', reason: 'run'}}, 'allow', 'replyWithCommandExecutionApprovalDecision', 'accept'],
    [{id: 'f', method: 'item/fileChange/requestApproval', params: {itemId: 'i'}}, 'deny', 'replyWithFileChangeApprovalDecision', 'decline'],
    [{id: 3, method: 'item/permissions/requestApproval', params: {permissions: {network: true}}}, 'allow', 'replyWithPermissionsRequestApprovalResponse', {permissions: {network: true}, scope: 'turn'}],
    [{id: 4, method: 'item/permissions/requestApproval', params: {permissions: {network: true}}}, 'deny', 'replyWithPermissionsRequestApprovalResponse', {permissions: {}, scope: 'turn'}],
  ];
  for (const [request, decision, method, response] of cases) {
    const app = codex([request], [{items: [{id: 'i', changes: [{path: 'a.txt', diff: '+x'}]}]}]), {requests: [view]} = await answers.read(app.manager, 't');
    assert.deepEqual([view.kind, view.proof, view.answerable], ['approval', true, true]);
    const input = {threadId: 't', requestId: view.requestId, digest: view.digest, answer: {decision}};
    await assert.rejects(answers.answer({manager: app.manager, gate, wait}, input), code('PROOF_REQUIRED'));
    await answers.answer({manager: app.manager, gate, wait}, {...input, proof: key.sign(lib.answerStatement({app: 'codex', ...input}))});
    assert.deepEqual(app.calls, [[method, request.id, response]]);
  }
});

test('Codex: questions keep their ids; secrets, unseen changes and unknown requests stay in the app', async t => {
  const answers = codexAnswer(lib), {gate} = trusted(t), ask = (over = {}) => ({id: 9, method: 'item/tool/requestUserInput', params: {questions: [{id: 'lang', header: 'h', question: '语言？', isOther: true, options: [{label: '中文', description: ''}], ...over}]}});
  const app = codex([ask()]), {requests: [view]} = await answers.read(app.manager, 't');
  await answers.answer({manager: app.manager, gate, wait}, {threadId: 't', requestId: view.requestId, digest: view.digest, answer: {answers: [{id: 'lang', selected: [], text: '都行'}]}});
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
  const key = passkey(), {gate} = trusted(t, key), {ctx, ask} = cordis(), waiting = deepseekWaiting(ctx, {gate});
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
  await assert.rejects(waiting.answer(input), code('PROOF_REQUIRED'));
  await waiting.answer({...input, proof: key.sign(lib.answerStatement({app: 'deepseek', ...input}))});
  assert.equal(await approval, 'allowed-once');
});

test('DeepSeek: an answer in the window, or a withdrawn request, passes through unchanged', async t => {
  const {gate} = trusted(t), {ctx, ask} = cordis(), waiting = deepseekWaiting(ctx, {gate}), agent = {session: {id: 's1'}};
  assert.equal(await ask('approval/request', {agent, toolName: 'x', signal: new AbortController().signal}, async () => 'rejected'), 'rejected');
  const stop = new AbortController(), pending = ask('user-questions/request', {agent, questions: [], signal: stop.signal}, () => new Promise(() => {}));
  stop.abort(new Error('stopped'));
  await assert.rejects(pending, /stopped/);
  assert.deepEqual(waiting.summary(), {});
  // A plan review is an approval although it is asked as a question.
  const plan = ask('user-questions/request', {agent, questions: [{id: 'p', question: '执行计划？', intent: {type: 'plan-review', approve: '执行'}, options: [{label: '执行'}, {label: '继续规划'}]}]}, () => new Promise(() => {}));
  void plan;
  const {requests: [view]} = await waiting.read({threadId: 's1'});
  assert.deepEqual([view.kind, view.proof], ['approval', true]);
  waiting.dispose();
  assert.equal(await ask('approval/request', {agent}, async () => 'own'), 'own');
});

test('Antigravity: questions and permissions are answered on their own step, once', async t => {
  const key = passkey(), {gate} = trusted(t, key), thread = '11111111-1111-4111-8111-111111111111', sent = [];
  const at = {metadata: {sourceTrajectoryStepInfo: {trajectoryId: 'tr', stepIndex: 7}}, status: 'CORTEX_STEP_STATUS_WAITING'};
  let step = {...at, requestedInteraction: {askQuestion: {questions: [{question: '颜色？', options: [{id: '1', text: '红'}, {id: '2', text: '蓝'}]}]}}};
  const native = {waiting: async () => step && antigravityRequest([{status: 'DONE'}, step]), liveHub: async () => ({}), rpc: async (method, body) => { sent.push([method, body]); step = null; }};
  const tools = new AntigravityTools({native, gate});
  const {requests: [ask]} = await tools.readWaiting(thread);
  await tools.answerWaiting(thread, {requestId: ask.requestId, digest: ask.digest, answer: {answers: [{id: 'q1', selected: ['蓝']}]}});
  assert.deepEqual(sent[0], ['HandleCascadeUserInteraction', {conversationId: thread, interaction: {trajectoryId: 'tr', stepIndex: 7,
    askQuestion: {responses: [{question: '颜色？', options: [{id: '1', text: '红'}, {id: '2', text: '蓝'}], isMultiSelect: false, selectedOptionIds: ['2']}]}}}]);
  step = {...at, requestedInteraction: {permission: {reason: '读文件'}}};
  const {requests: [permission]} = await tools.readWaiting(thread), input = {threadId: thread, requestId: permission.requestId, digest: permission.digest, answer: {decision: 'allow'}};
  await assert.rejects(tools.answerWaiting(thread, input), code('PROOF_REQUIRED'));
  await tools.answerWaiting(thread, {...input, proof: key.sign(lib.answerStatement({app: 'antigravity', ...input}))});
  assert.deepEqual(sent[1][1].interaction.permission, {allow: true, scope: 'PERMISSION_SCOPE_ONCE'});
  assert.equal(antigravityRequest([{...at, metadata: {}, requestedInteraction: {permission: {}}}]).view.answerable, false, 'a step without its place cannot be answered');
});

test('the first passkey is trusted on sight, later ones only by a passkey of this machine', async t => {
  const {dir} = trusted(t), own = passkey('desk'), second = passkey('desk2'), laptop = passkey('laptop'), offers = [{nodeId: 'n_l', approver: laptop.approver}], settled = [];
  const answers = createAnswers({root: dir, name: 'desk', confirm: async () => true, writeJson: (file, value) => { fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, JSON.stringify(value)); },
    router: async (route, body) => { if (route === '/v1/approvers/offers') return {offers}; settled.push([route, body.nodeId]); return {}; }});
  assert.equal((await answers.call('enroll', {approver: own.approver})).approvers.length, 1);
  assert.equal((await answers.call('enroll', {approver: second.approver})).error.code, 'PROOF_REQUIRED');
  assert.equal((await answers.call('accept', {nodeId: 'n_l', credentialId: laptop.approver.credentialId, proof: laptop.sign(lib.approverStatement(laptop.approver))})).error.code, 'PROOF_UNTRUSTED');
  const accepted = await answers.call('accept', {nodeId: 'n_l', credentialId: laptop.approver.credentialId, proof: own.sign(lib.approverStatement(laptop.approver))});
  assert.deepEqual(accepted.approvers.map(item => [item.name, item.local]), [['desk', true], ['laptop', false]]);
  assert.deepEqual(settled, [['/v1/approvers/settle', 'n_l']]);
  // Another machine's passkey answers chats here but cannot let further ones in.
  assert.equal((await answers.call('enroll', {approver: second.approver, proof: laptop.sign(lib.approverStatement(second.approver))})).error.code, 'PROOF_UNTRUSTED');
  await assert.rejects(answers.call('constructor', {}), /Unknown answer action/);
});

test('another machine reads and answers only shared chats, always with a passkey', async t => {
  const {dir} = trusted(t), calls = [], peer = {nodeId: 'n_peer', name: 'laptop'};
  const remote = {state: {}, exposure: () => ({}), protectedIds: () => ['secret'], readForPeer: async (_p, _c, hidden, {threadId}) => hidden.includes(threadId) ? {error: 'THREAD_NOT_EXPOSED'} : {thread: {}},
    resolveNode: node => node, nodeEntry: id => ({nodeId: id, features: id === 'new' ? ['rpc', 'answer'] : ['rpc']}), ask: async () => ({body: null})};
  const answers = new WaitingAnswers({router: {save() {}, backendRequest: async (...args) => { calls.push(args); return {requests: []}; }}, remote, directory: dir});
  await assert.rejects(answers.handle('waiting.answer', peer, {app: 'claude', threadId: 'secret'}), code('THREAD_NOT_EXPOSED'));
  assert.equal(calls.length, 0);
  await answers.handle('waiting.answer', peer, {app: 'claude', threadId: 'open', requestId: 'r', digest: 'd', answer: {decision: 'allow'}, requireProof: false});
  assert.equal(calls[0][3].requireProof, true, 'the other machine cannot waive the passkey');
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8'), /signature/);
  await assert.rejects(answers.answer({node: 'old', app: 'claude', threadId: 'x'}), code('NODE_TOO_OLD'));
  await assert.rejects(answers.answer({node: 'new', app: 'claude', threadId: 'x'}), code('ANSWER_UNKNOWN'));
  const {approver} = passkey('laptop');
  assert.deepEqual(await answers.handle('approver.offer', peer, {approver}), {status: 'pending'});
  assert.equal(fs.existsSync(path.join(dir, 'approvers.json')), false, 'an offer alone trusts nothing');
  assert.equal(answers.offers().offers[0].approver.credentialId, approver.credentialId);
  const [small, big] = boundRequests([{requestId: 'a', digest: 'd', kind: 'approval', answerable: true, proof: true}, {requestId: 'b', digest: 'e', kind: 'approval', detail: 'x'.repeat(200000), answerable: true, proof: true}]);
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

test('DeepSeek: a plan review that outlived its call still needs the passkey; a lost race is told', async t => {
  const key = passkey(), {gate} = trusted(t, key), {ctx, ask} = cordis(), sent = [], agent = {session: {id: 's1'}};
  const intent = {kind: 'plan-review', approve: 'Approve'}, plan = labels => [{id: 'p', question: 'Go?', detail: 'plan', intent, options: labels.map(label => ({label}))}];
  let active = [{state: 'continued', callId: 'c', questions: plan(['Approve', 'Reject'])}];
  ctx.get = () => ({answer: (_agent, callId, value) => { sent.push([callId, value]); return true; }}); ctx.agents.get = () => agent;
  ctx.sessionController.projections = async () => ({values: {userQuestions: {active}}});
  const waiting = deepseekWaiting(ctx, {gate}), {requests: [late]} = await waiting.read({threadId: 's1'});
  assert.deepEqual([late.kind, late.proof], ['approval', true]);
  const input = {threadId: 's1', requestId: late.requestId, digest: late.digest};
  await assert.rejects(waiting.answer({...input, answer: {answers: [{id: 'p', selected: ['Approve']}]}}), code('PROOF_REQUIRED'));
  const deny = {...input, answer: {decision: 'deny'}};
  await waiting.answer({...deny, proof: key.sign(lib.answerStatement({app: 'deepseek', ...deny}))});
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
  const {file} = trusted(t), tools = new ClaudeTools('unused', {approversFile: file}); let sent = 0;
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

test('an offer cannot replace a registered passkey', async t => {
  const {dir} = trusted(t), own = passkey('desk'), other = {...passkey('evil').approver, credentialId: own.approver.credentialId};
  fs.mkdirSync(path.join(dir, 'runtime/approvals'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'runtime/approvals/approvers.json'), JSON.stringify({version: 1, approvers: [{...own.approver, local: true}]}));
  const answers = createAnswers({root: dir, confirm: async () => true, writeJson() { assert.fail('nothing may be written'); }, router: async () => ({offers: [{nodeId: 'n', approver: other}]})});
  assert.equal((await answers.call('accept', {nodeId: 'n', credentialId: other.credentialId, proof: own.sign(lib.approverStatement(other))})).error.code, 'BAD_APPROVER');
  const peers = new WaitingAnswers({router: {save() {}}, remote: {state: {}}, directory: path.join(dir, 'runtime/approvals')});
  assert.throws(() => peers.receiveOffer({nodeId: 'n'}, other), code('BAD_APPROVER'));
});

test('a request delivered twice runs once', async () => {
  const {RemotePeers} = await import('../../src/mcp/remote-peers.mjs');
  let runs = 0; const peers = Object.assign(Object.create(RemotePeers.prototype), {runRequest: async () => { runs++; await new Promise(setImmediate); return {}; }});
  await Promise.all([peers.handleRequest('n', 'x', {id: 'r'}, {}), peers.handleRequest('n', 'x', {id: 'r'}, {})]);
  assert.equal(runs, 1);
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
