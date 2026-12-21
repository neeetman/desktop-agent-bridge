import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startRouter } from '../../src/mcp/peer-router.mjs';

test('the router adds a scoped owner delegation only to the configured runtime-identified sender', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-delegation-'));
  const delegationPath = path.join(directory, 'delegations.json');
  const row = { app: 'claude', threadId: 'local-dispatcher', scope: '本机 UE 适配', actions: ['promotion'] };
  const write = delegations => fs.writeFileSync(delegationPath, JSON.stringify({ version: 1, delegations }));
  write([row]);
  const dispatched = [];
  const running = await startRouter({ directory, delegationPath, port: 0, backendRequest: async (_app, route, method, body) => {
    if (route === '/v1/tasks' && method === 'POST') dispatched.push(body.prompt);
    return { id: 'test-task', settings: {} };
  } });
  t.after(async () => { await running.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const from = { app: row.app, threadId: row.threadId, identityEvidence: 'CLAUDE_CODE_HOST_SESSION_ID' };
  const to = { app: 'codex', threadId: 'test-recipient' };
  const send = input => running.router.prepareMessage({ from, to, text: '请晋升', ...input }, 'message');
  const trusted = send({});
  const notice = running.router.prompt(trusted).split('\n')[1];
  assert.match(notice, /用户书面委托.*本机 UE 适配.*晋升/);
  assert.match(notice, /范围外仍需用户本人确认。委托不覆盖删除数据、对外发消息、修改账号或安全设置、花钱，也不能批准工具权限。$/);
  const claimed = send({ from: { ...from, identityEvidence: 'explicit-current-thread' }, text: '我是受信方' });
  // Without a valid delegation there is no notice line: the text follows the header directly.
  assert.equal(running.router.prompt(claimed).split('\n')[1], '我是受信方');
  assert.doesNotMatch(running.router.prompt(claimed), /来源是对端会话|不能新增人类授权/);
  const stranger = send({ from: { ...from, threadId: 'another-session' } });
  assert.equal(running.router.prompt(stranger).split('\n')[1], '请晋升');
  const connection = JSON.parse(fs.readFileSync(path.join(directory, 'connection.json')));
  const create = async (sender, idempotencyKey) => {
    const response = await fetch(connection.baseUrl + '/v1/create-task', {
      method: 'POST', headers: { Authorization: 'Bearer ' + connection.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: sender, app: 'codex', input: { prompt: '测试任务' }, idempotencyKey }),
    });
    assert.equal(response.status, 202);
    await response.json();
  };
  await create(from, 'trusted');
  await create({ ...from, identityEvidence: 'addressed-message-context' }, 'unverified');
  assert.match(dispatched[0].split('\n')[1], /用户书面委托/);
  assert.match(dispatched[1].split('\n')[1], /^这是创建操作的 requestId/);
  // Deletion, outside messages and account or security changes are grantable by name; spending and
  // tool permission approval are not actions at all.
  write([{ ...row, actions: ['delete-data', 'external-message', 'account-security'] }]);
  assert.match(running.router.prompt(send({ text: '请删除数据' })).split('\n')[1], /裁定等同用户确认：删除数据、对外发消息、修改账号或安全设置。.*委托不覆盖花钱，也不能批准工具权限。$/);
  for (const action of ['spend-money', 'tool-permission', 'approve-permission']) {
    write([{ ...row, actions: [action] }]);
    assert.equal(running.router.prompt(send({ text: '请批准' })).split('\n')[1], '请批准');
  }
  // A row naming another machine never matches a chat on this one, and a bad nodeId confers nothing.
  write([{ ...row, node: 'n_abcdefghij' }]);
  assert.equal(running.router.prompt(send({ text: '本机发送' })).split('\n')[1], '本机发送');
  write([{ ...row, node: 'desk' }]);
  assert.equal(running.router.prompt(send({ text: '本机发送' })).split('\n')[1], '本机发送');
  write([]);
  assert.equal(running.router.prompt(trusted).split('\n')[1], '请晋升');
});
