import test from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeTools, claudeTurns } from '../../src/adapters/claude/claude-native.mjs';

test('Claude transcripts distinguish tool results, assistant progress, final answers and failures', () => {
  const turns = claudeTurns([
    { type: 'user', uuid: 'u1', message: { content: 'task' } },
    { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'progress' }], stop_reason: 'tool_use' } },
    { type: 'user', uuid: 'tool', message: { content: [{ type: 'tool_result', content: 'ok' },{type:'text',text:'tool-attached reminder'}] } },
    { type: 'assistant', uuid: 'a2', message: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } },
    { type: 'result', uuid: 'r1', subtype: 'success', result: 'done' },
    { type: 'user', uuid: 'u2', message: { content: 'again' } },
    { type: 'result', uuid: 'r2', subtype: 'error_during_execution', errors: ['failed'] },
  ], {});
  assert.equal(turns.length, 2);
  assert.equal(turns[0].status, 'completed');
  assert.deepEqual(turns[0].items.map(item => [item.phase, item.text]), [['commentary', 'progress'], ['final_answer', 'done']]);
  assert.equal(turns[1].status, 'failed');
});

test('CLI-local model commands cannot create or interrupt tracked model turns', () => {
  const turns = claudeTurns([
    {type:'user',uuid:'local-name',message:{content:'<command-name>/model</command-name>\n<command-args>test</command-args>'}},
    {type:'user',uuid:'local-output',message:{content:'<local-command-stdout>Set model to test</local-command-stdout>'}},
    {type:'user',uuid:'actual',message:{content:'[bridge] actual request'}},
    {type:'assistant',message:{content:[{type:'text',text:'progress'}],stop_reason:'tool_use'}},
    {type:'user',uuid:'late-command',message:{content:[{type:'text',text:'<command-name>/model</command-name>'}]}},
    {type:'user',uuid:'late-error',message:{content:'<local-command-stderr>local output</local-command-stderr>'}},
    {type:'assistant',message:{content:[{type:'text',text:'done'}],stop_reason:'end_turn'}},
    {type:'user',uuid:'next',message:{content:'next request'}},
  ], {turnRunning:true});
  assert.deepEqual(turns.map(t=>t.id), ['actual','next']);
  assert.equal(turns[0].status,'completed');
  assert.equal(turns[0].supersededByTurnId,undefined);
  assert.deepEqual(turns[0].items.map(t=>t.text),['progress','done']);
  assert.equal(turns[1].status,'inProgress');
});

test('Claude effort setter returns void: verify metadata before sending and reject mismatches', async () => {
  const tools = new ClaudeTools(); const calls = [];
  tools.native = { async request(method, args) { calls.push([method, args]); if (method === 'getSession') return { effort: 'low' }; } };
  await tools.call('send_message_to_thread', { threadId: 't', thinking: 'low', prompt: 'wake' });
  assert.deepEqual(calls.map(call => call[0]), ['setEffort', 'getSession', 'sendMessage']);
  calls.length = 0;
  await assert.rejects(tools.call('send_message_to_thread', { threadId: 't', thinking: 'high', prompt: 'wake' }), /read back low/);
  assert.equal(calls.some(call => call[0] === 'sendMessage'), false);
});

test('Claude thread reads preserve native archive status for notification routing',async()=>{
  const tools=new ClaudeTools();
  tools.native={request:async(method)=>method==='getSession'?{sessionId:'archived-chat',isArchived:true}: {messages:[],hasMore:false}};
  const result=await tools.call('read_thread',{threadId:'archived-chat'});
  assert.equal(result.thread.archived,true);assert.equal(result.thread.id,'archived-chat');
});

test('historical final answers followed by a new user turn complete without relying on a missing result event',()=>{
 const turns=claudeTurns([{type:'user',uuid:'old',message:{content:'old task'}},{type:'assistant',uuid:'done',timestamp:'old-final-time',message:{content:[{type:'text',text:'old answer'}],stop_reason:'end_turn'}},{type:'user',uuid:'current',message:{content:'new task'}},{type:'assistant',uuid:'progress',message:{content:[{type:'text',text:'working'}],stop_reason:'tool_use'}}],{turnRunning:true,isRunning:true});
 assert.equal(turns[0].status,'completed');assert.equal(turns[0].completionEvidence,'native-final-message-before-next-user');assert.equal(turns[1].status,'inProgress');
 const unfinished=claudeTurns([{type:'user',uuid:'u',message:{content:'task'}},{type:'assistant',message:{content:[{type:'text',text:'progress'}],stop_reason:'tool_use'}},{type:'user',uuid:'v',message:{content:'interruption'}}],{});assert.equal(unfinished[0].status,'interrupted');assert.equal(unfinished[0].supersededByTurnId,'v');assert.equal(unfinished[0].items.some(item=>item.phase==='final_answer'),false);
});

test('tracked turn lookup pages native history by exact UUID and never substitutes a recent turn',async()=>{
 const tools=new ClaudeTools(),calls=[];
 tools.native={request:async(method,args)=>{calls.push([method,args]);if(method==='getSession')return {turnRunning:true,isRunning:true};if(args[1]==='')return {found:true,hasMore:true,messages:[{type:'user',uuid:'new',message:{content:'new task'}}]};return {found:true,hasMore:false,messages:[{type:'user',uuid:'old',message:{content:'old task'}},{type:'assistant',uuid:'old-final',message:{content:[{type:'text',text:'old answer'}],stop_reason:'end_turn'}}]};}};
 const turn=await tools.readTrackedTurn('chat','old');assert.equal(turn.id,'old');assert.equal(turn.status,'completed');assert.equal(turn.items.at(-1).text,'old answer');assert.equal(calls[1][1][1],'new');
 assert.equal(await tools.readTrackedTurn('chat','missing'),null);
});
test('a Claude chat created with a cwd starts in that folder', async () => {
  const { default: fs } = await import('node:fs'), { default: os } = await import('node:os'), { default: path } = await import('node:path');
  const tools = new ClaudeTools();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cwd-'));
  try {
    const execution = await tools.prepareExecution({ cwd: folder, target: { type: 'projectless' } });
    assert.equal(execution.cwd, path.resolve(folder));
    await assert.rejects(tools.prepareExecution({ cwd: path.join(folder, 'missing'), target: { type: 'projectless' } }), e => e.code === 'CWD_NOT_FOUND');
    await assert.rejects(tools.prepareExecution({ cwd: folder, target: { type: 'project', projectId: 'p' } }), /not both/);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test('Claude thread lists carry the server id of a chat that has one, for links into Claude', async () => {
  const tools = new ClaudeTools();
  tools.native.request = async () => ({ sessions: [
    { sessionId: 'local_a', cwd: 'D:/w', title: 'with', lastActivityAt: 2, bridgeSessionId: 'session_01A3wQJM8KznnUFvLyZeuakV' },
    { sessionId: 'local_b', cwd: 'D:/w', title: 'without', lastActivityAt: 1 },
    { sessionId: 'local_c', cwd: 'D:/w', title: 'odd', lastActivityAt: 0, bridgeSessionId: 'https://claude.ai/code/x' },
    // Remote Control was turned off: only the list is left, newest last.
    { sessionId: 'local_d', cwd: 'D:/w', title: 'kept', lastActivityAt: -1, bridgeSessionIds: ['session_older1', 'cse_01NewerNewer'] },
    { sessionId: 'local_e', cwd: 'D:/w', title: 'both', lastActivityAt: -2, bridgeSessionId: 'session_current', bridgeSessionIds: ['session_current', 'session_other1'] },
    { sessionId: 'local_f', cwd: 'D:/w', title: 'empty', lastActivityAt: -3, bridgeSessionIds: [] },
    { sessionId: 'local_g', cwd: 'D:/w', title: 'odd list', lastActivityAt: -4, bridgeSessionIds: [null] },
  ] });
  const { threads } = await tools.call('list_threads', { limit: 10 });
  assert.deepEqual(threads.map(t => [t.id, t.linkId]), [['local_a', 'session_01A3wQJM8KznnUFvLyZeuakV'], ['local_b', undefined], ['local_c', undefined],
    ['local_d', 'session_01NewerNewer'], ['local_e', 'session_current'], ['local_f', undefined], ['local_g', undefined]]);
});

test('an idle Claude chat whose last turn ends on a plain-text question waits for its person', async () => {
  const tools = new ClaudeTools(); const tails = [];
  const said = (...lines) => ({ messages: [{ type: 'user', message: { content: 'go' } }, { type: 'assistant', message: { content: [{ type: 'text', text: lines.join('\n') }] } }, { type: 'result' }] });
  const transcripts = { local_q: said('PR 已开好。', '', '**需要你决定：现在就合并吗？**'), local_s: said('修好后我再告诉你。'), local_r: said('要合并吗？') };
  tools.native.request = async (method, args) => {
    if (method === 'getTranscriptTail') { tails.push(args[0]); return transcripts[args[0]]; }
    return { sessions: [
      { sessionId: 'local_q', cwd: 'D:/w', lastActivityAt: 3, postTurnSummary: { status_category: 'review_ready', summarizes_uuid: 'u1' } },
      { sessionId: 'local_s', cwd: 'D:/w', lastActivityAt: 2, postTurnSummary: { status_category: 'review_ready', summarizes_uuid: 'u2' } },
      { sessionId: 'local_r', cwd: 'D:/w', lastActivityAt: 1, turnRunning: true, postTurnSummary: { status_category: 'review_ready', summarizes_uuid: 'u3' } },
      { sessionId: 'local_c', cwd: 'D:/w', lastActivityAt: 0, postTurnSummary: { status_category: 'completed' } },
    ] };
  };
  const first = await tools.call('list_threads', { limit: 10 });
  assert.deepEqual(first.threads.map(t => [t.id, t.awaiting?.question]), [['local_q', '需要你决定：现在就合并吗？'], ['local_s', undefined], ['local_r', undefined], ['local_c', undefined]]);
  assert.deepEqual(tails, ['local_q', 'local_s'], 'only idle review_ready chats are read');
  await tools.call('list_threads', { limit: 10 });
  assert.equal(tails.length, 2, 'a turn is read once');
});

test('a crashed Claude page is a known-unsent refusal; other native errors stay uncertain', async () => {
  const { lifecycleError } = await import('../../src/adapters/claude/claude-lifecycle.mjs');
  for (const error of ['Render frame was disposed before WebFrameMain could be accessed', 'Claude app page unavailable']) {
    const gone = lifecycleError({ error });
    assert.equal(gone.code, 'APP_WINDOW_UNAVAILABLE'); assert.equal(gone.status, 503); assert.equal(gone.dispatchNotStarted, true);
  }
  for (const error of ['Script failed to execute', 'Error: chat said: Claude app page unavailable']) {
    const other = lifecycleError({ error }); assert.equal(other.dispatchNotStarted, undefined); assert.equal(other.code, undefined);
  }
  assert.deepEqual({ ...lifecycleError({ error: 'x', code: 'C', status: 400, dispatchNotStarted: true }) }, { code: 'C', status: 400, dispatchNotStarted: true });
});

test('Claude archives an idle chat once and confirms it', async () => {
  const session = { sessionId: 's', isArchived: false, turnRunning: true }, calls = [];
  const tools = new ClaudeTools();
  tools.native = { request: async (method, args) => {
    calls.push(method);
    if (method === 'getSession') return args[0] === 's' ? { ...session } : null;
    session.isArchived = method === 'archive';
  } };
  const quick = { waitMs: 1, attempts: 2 };
  // A running chat is left alone.
  await assert.rejects(tools.archiveThread('s', true, 'local', quick), { code: 'THREAD_BUSY' });
  assert.ok(!calls.includes('archive'));
  session.turnRunning = false;
  await tools.archiveThread('s', true, 'local', quick);
  await tools.archiveThread('s', true, 'local', quick);
  assert.equal(calls.filter(name => name === 'archive').length, 1);
  await tools.archiveThread('s', false, 'local', quick);
  assert.equal(session.isArchived, false);
  await assert.rejects(tools.archiveThread('gone'), { code: 'THREAD_NOT_FOUND' });
});
