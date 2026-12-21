import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { queryThreads, threadAwaiting } from '../../src/core/contracts.mjs';
import { claudeAwaiting } from '../../src/adapters/claude/claude-native.mjs';
import { RemotePeers } from '../../src/mcp/remote-peers.mjs';

test('Codex runtime flags become a waiting hint; other shapes give none', () => {
  assert.deepEqual(threadAwaiting({ status: 'active', activeFlags: ['waitingOnUserInput'] }), { kind: 'input' });
  assert.deepEqual(threadAwaiting({ status: { type: 'active', activeFlags: ['waitingOnApproval'] } }), { kind: 'approval' });
  assert.equal(threadAwaiting({ status: 'active', activeFlags: [] }), null);
  assert.equal(threadAwaiting({ status: 'idle', activeFlags: ['waitingOnUserInput'] }), null, 'only an active chat waits');
  assert.equal(threadAwaiting({ status: 'active' }), null, 'no flags, no guess');
  assert.deepEqual(threadAwaiting({ status: 'idle', awaiting: { kind: 'input', question: 'Q' } }), { kind: 'input', question: 'Q' }, 'an adapter may set it itself');
  const raw = { defaultKind: 'codex', pinnedThreads: [{ id: 'a', kind: 'codex', hostId: 'local', status: 'active', activeFlags: ['waitingOnUserInput'] }],
    threads: [{ id: 'b', kind: 'codex', hostId: 'local', status: 'active', activeFlags: [], awaiting: { kind: 'bogus' } }] };
  const out = queryThreads(raw, new URLSearchParams({ kind: 'all' }));
  assert.deepEqual(out.pinnedThreads[0].awaiting, { kind: 'input' });
  assert.equal('awaiting' in out.threads[0], false, 'an unknown kind is dropped, not passed on');
});

test('Claude waiting state comes from the session view, without an approval\'s input', () => {
  const question = claudeAwaiting({ isRunning: true, pendingToolPermissions: [{ toolName: 'AskUserQuestion', input: { questions: [{ question: '选哪个方案？', options: [{ label: 'A' }, { label: 'B' }] }] } }] });
  assert.deepEqual(question, { kind: 'input', question: '选哪个方案？', options: ['A', 'B'] });
  const approval = claudeAwaiting({ isRunning: true, pendingToolPermissions: [{ toolName: 'Bash', title: 'Run a command', input: { command: 'cat secret.txt' } }] });
  assert.deepEqual(approval, { kind: 'approval', tool: 'Bash', title: 'Run a command' });
  assert.doesNotMatch(JSON.stringify(approval), /secret/, 'a tool input never leaves the adapter');
  assert.deepEqual(claudeAwaiting({ pendingCwdTrustPrompt: { path: 'D:/x' } }), { kind: 'approval', prompt: 'CwdTrust' });
  assert.deepEqual(claudeAwaiting({ isRunning: false, postTurnSummary: { status_category: 'blocked', needs_action: '要合并到 main 吗？' } }), { kind: 'input', question: '要合并到 main 吗？' });
  assert.deepEqual(claudeAwaiting({ isRunning: false, postTurnSummary: { status_category: 'need_input', status_detail: '等你确认' } }), { kind: 'input', question: '等你确认' });
  assert.equal(claudeAwaiting({ isRunning: true, postTurnSummary: { status_category: 'blocked', needs_action: 'old' } }), null, 'a running turn has moved on');
  assert.equal(claudeAwaiting({ isRunning: false, postTurnSummary: { status_category: 'completed' } }), null);
  // A turn that ends on a question with reply buttons waits for its person; while the next turn runs it does not.
  const box = { afterUuid: 'u1', recap: '已提交', ask: '要推送这两个提交吗？', actions: [{ label: '推送并重启' }, { label: '先不推送' }] };
  assert.deepEqual(claudeAwaiting({ isRunning: false, turnRunning: false, answerBox: box }), { kind: 'input', question: '要推送这两个提交吗？', options: ['推送并重启', '先不推送'] });
  assert.equal(claudeAwaiting({ isRunning: true, turnRunning: true, answerBox: box }), null);
  assert.deepEqual(claudeAwaiting({ isRunning: false, answerBox: { ask: '继续吗？' } }), { kind: 'input', question: '继续吗？' });
  assert.equal(claudeAwaiting({ isRunning: false, answerBox: { ask: '   ', actions: [{ label: 'x' }] } }), null);
  assert.equal(claudeAwaiting({}), null);
  assert.equal(claudeAwaiting({ pendingToolPermissions: 'garbage' }), null);
});

test('over the relay an owner learns only that a chat waits and of which kind; other machines learn nothing', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-awaiting-'));
  try {
    fs.writeFileSync(path.join(directory, 'exposure.json'), JSON.stringify({ version: 1, rules: [{ peers: ['*'], app: 'claude', threads: ['local_a'], allow: ['list'] }] }));
    const listed = { threads: [{ id: 'local_a', title: 'Chat', status: 'idle', updatedAt: 1, awaiting: { kind: 'input', question: '私密问题', options: ['A'] } }] };
    const router = { directory, state: {}, save() {}, commitQueue() {}, backendRequest: async () => listed };
    const peers = new RemotePeers(router, { relayDirectory: directory });
    const owner = await peers.listThreads('n_owner', { app: 'claude' }, { controller: true });
    assert.deepEqual(owner.results[0].threads[0], { id: 'local_a', title: 'Chat', status: 'idle', updatedAt: 1, awaiting: 'input' });
    assert.doesNotMatch(JSON.stringify(owner), /私密问题/);
    const peer = await peers.listThreads('n_peer', { app: 'claude' });
    assert.equal('awaiting' in peer.results[0].threads[0], false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
