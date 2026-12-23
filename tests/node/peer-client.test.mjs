import {projectURL} from "../../src/lib/paths.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { peerToolsFor } from '../../src/mcp/peer-catalog.mjs';
import { callPeerTool } from '../../src/mcp/peer-call.mjs';
import { DesktopTools } from '../../src/adapters/codex/native.mjs';
import { startBridge } from '../../src/core/bridge.mjs';

test('MCP metadata identifies the current chat and cannot be overridden by a different supplied source', async () => {
  const child = spawn(process.execPath, [fileURLToPath(projectURL("peer-client.mjs"))], { windowsHide: true });
  let output = ''; child.stdout.on('data', data => output += data);
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'codex-mcp-client', version: 'test' }, capabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bridge_self', arguments: {}, _meta: { threadId: 'current-chat' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'bridge_self', arguments: { fromThreadId: 'another-chat' }, _meta: { threadId: 'current-chat' } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'bridge_self', arguments: {}, _meta: { threadId: 'second-chat' } } },
  ];
  child.stdin.end(messages.map(JSON.stringify).join('\n') + '\n');
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
  assert.equal(code, 0);
  const results = output.trim().split('\n').map(JSON.parse);
  assert.equal(results.find(x=>x.id===2).result.tools.length, 23);
  const tools=results.find(x=>x.id===2).result.tools;assert.ok(tools.find(t=>t.name==='bridge_create_task').inputSchema.properties.sandboxMode.enum.includes('danger-full-access'));assert.ok(tools.some(t=>t.name==='bridge_set_permissions'));
  assert.deepEqual(tools.find(t=>t.name==='bridge_send').inputSchema.properties.toApp.enum, ['codex', 'claude', 'deepseek', 'antigravity']);
  assert.deepEqual(tools.find(t=>t.name==='bridge_request_decision').inputSchema.properties.toApp.enum, ['claude', 'deepseek', 'antigravity']);
  assert.deepEqual(tools.find(t=>t.name==='bridge_list_threads').inputSchema.properties.app.enum, ['codex','claude','deepseek','antigravity','all']);
  const identity = JSON.parse(results.find(x=>x.id===3).result.content[0].text);
  assert.equal(identity.threadId, 'current-chat'); assert.equal(identity.app, 'codex');
  const mismatch = results.find(x=>x.id===4).result;
  assert.equal(mismatch.isError, true); assert.match(mismatch.content[0].text, /disagrees/);
  assert.equal(JSON.parse(results.find(x=>x.id===5).result.content[0].text).threadId, 'second-chat');
});

test('peerToolsFor and callPeerTool exclude and reject same-app Antigravity calls', async () => {
  const agyTools = peerToolsFor('antigravity');
  for (const toolName of ['bridge_send', 'bridge_read_thread']) {
    // Listed so a chat can reach the same app on another machine; local same-app calls are still rejected below.
    assert.deepEqual(agyTools.find(t => t.name === toolName).inputSchema.properties.toApp.enum, ['codex', 'claude', 'deepseek', 'antigravity']);
    assert.ok(agyTools.find(t => t.name === toolName).inputSchema.properties.toNode);
  }
  for (const toolName of ['bridge_request_decision', 'bridge_create_task']) {
    const enumVals = agyTools.find(t => t.name === toolName).inputSchema.properties.toApp.enum;
    assert.ok(!enumVals.includes('antigravity'), `${toolName} should omit antigravity`);
    assert.deepEqual(enumVals, ['codex', 'claude', 'deepseek']);
  }
  assert.deepEqual(agyTools.find(t => t.name === 'bridge_list_threads').inputSchema.properties.app.enum, ['codex', 'claude', 'deepseek', 'antigravity', 'all'], 'the same app can be listed on another machine');

  const queriedApps = [];
  const ctx = {
    callerApp: 'antigravity',
    request: async (_route, body) => { queriedApps.push(body.app); return { threads: [] }; },
    self: async () => ({ app: 'antigravity', threadId: 'agy-self' }),
    identity: async () => ({ app: 'antigravity', threadId: 'agy-self', needsThreadId: false }),
  };
  const listed = await callPeerTool('bridge_list_threads', { app: 'all', q: 'test' }, ctx);
  assert.deepEqual(queriedApps, ['codex', 'claude', 'deepseek']);
  assert.deepEqual(listed.results.map(r => r.app), ['codex', 'claude', 'deepseek']);

  for (const [toolName, args] of [
    ['bridge_list_threads', { app: 'antigravity' }],
    ['bridge_read_thread', { toApp: 'antigravity', toThreadId: 'other-agy' }],
    ['bridge_send', { toApp: 'antigravity', toThreadId: 'other-agy', text: 'loopback' }],
    ['bridge_request_decision', { toApp: 'antigravity', toThreadId: 'other-agy', question: 'Q', options: ['A', 'B'] }],
    ['bridge_create_task', { toApp: 'antigravity', prompt: 'P', idempotencyKey: 'k1' }],
  ]) {
    await assert.rejects(
      callPeerTool(toolName, args, ctx),
      err => err.code === 'SAME_APP_FORBIDDEN' && err.dispatchNotStarted === true && /ANTIGRAVITY_AGENTAPI_EXE/.test(err.message),
    );
  }
  const routed = [];
  const remoteCtx = { ...ctx, request: async (route, body) => { routed.push([route, body]); return { ok: true }; } };
  await callPeerTool('bridge_list_threads', { app: 'antigravity', node: 'laptop' }, remoteCtx);
  assert.deepEqual(routed.splice(0).map(([route, body]) => [route, body.node, body.app]), [['/v1/relay/threads', 'laptop', 'antigravity']]);
  await callPeerTool('bridge_send', { toApp: 'antigravity', toThreadId: 'agy-on-laptop', toNode: 'laptop', text: 'hi', messageId: 'm' }, remoteCtx);
  await callPeerTool('bridge_read_thread', { toApp: 'antigravity', toThreadId: 'agy-on-laptop', toNode: 'laptop' }, remoteCtx);
  assert.deepEqual(routed.map(([route, body]) => [route, body.to?.node ?? body.node]), [['/v1/send', 'laptop'], ['/v1/relay/thread', 'laptop']]);
});

test('DesktopTools resolves remote-control hostId on cold read_thread and bridge tracks remote notification turn completion', async () => {
  const remoteId = '01a21268-b0a5-74f0-aa57-e3ae9c50239a';
  const remoteHost = 'remote-control:env_e_6a42b6930fa88324b6aca9e7e9072c33';
  const rpcCalls = [];
  let remoteTurns = [{ id: 'old-turn', status: 'completed', items: [] }];

  const tools = new DesktopTools('\\\\.\\pipe\\unused', 'caller-1', {
    guardRuntime: async (_app, _cap, fn) => fn({ binding: { generation: 1, activationEpoch: 1 }, runningBuild: {} }),
    windowGuard: async () => {},
  });
  tools.rpc.request = async (method, params) => {
    if (method === 'tools/list') {
      return { tools: [{ name: 'send_message_to_thread', inputSchema: { type: 'object' } }] };
    }
    rpcCalls.push({ tool: params.tool, arguments: params.arguments });
    if (params.tool === 'list_threads') {
      return { content: [{ text: JSON.stringify({ pinnedThreads: [], threads: [{ id: remoteId, hostId: remoteHost, kind: 'codex' }] }) }] };
    }
    if (params.tool === 'read_thread') {
      if (params.arguments.hostId !== remoteHost) {
        throw new Error(`No Codex thread found for threadId: ${params.arguments.threadId}. Hosts without a readable match: local`);
      }
      return { content: [{ text: JSON.stringify({ thread: { id: remoteId, hostId: remoteHost, kind: 'codex', status: { type: 'idle' } }, turns: remoteTurns }) }] };
    }
    if (params.tool === 'send_message_to_thread') {
      assert.equal(params.arguments.hostId, remoteHost);
      remoteTurns = [{ id: 'new-rc-turn', status: 'completed', items: [{ id: 'i1', type: 'agentMessage', phase: 'final_answer', text: 'MSI reply ok' }] }, ...remoteTurns];
      return { content: [{ text: JSON.stringify({ ok: true }) }] };
    }
    throw new Error(`Unexpected tool ${params.tool}`);
  };

  // Cold read_thread without hostId discovers remoteHost via list_threads fallback
  const cold = await tools.call('read_thread', { threadId: remoteId, hostId: 'local' });
  assert.equal(cold.thread.hostId, remoteHost);

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-rc-'));
  const bridge = await startBridge({ tools, stateDir, port: 0, pollMs: 30, enableIpc: false });
  try {
    const res = await fetch(`${bridge.baseUrl}/v1/threads/${remoteId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridge.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'peer-router:11111111-1111-1111-1111-111111111111' },
      body: JSON.stringify({ prompt: 'hello remote', callbackMode: 'peer', peerNotification: true, hostId: remoteHost, trackTurnCompletion: true }),
    });
    assert.equal(res.status, 202);
    const created = await res.json();
    let finalTask;
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 40));
      const check = await fetch(`${bridge.baseUrl}/v1/tasks/${created.id}`, { headers: { Authorization: `Bearer ${bridge.token}` } });
      finalTask = await check.json();
      if (finalTask.status === 'completed') break;
    }
    assert.equal(finalTask.status, 'completed');
    assert.equal(finalTask.turnId, 'new-rc-turn');
    assert.equal(finalTask.result, 'MSI reply ok');
  } finally {
    await bridge.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
