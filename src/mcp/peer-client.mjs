import {projectURL} from "../lib/paths.mjs";
import { peerTools as baseTools, peerToolsFor } from './peer-catalog.mjs';
import { callPeerTool } from './peer-call.mjs';
import { delegationInstructions } from './delegations.mjs';
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { lifecycle } from '../adapters/claude/claude-lifecycle.mjs';
import { spawn } from 'node:child_process';
import {publicResult,errorData} from '../core/collaboration.mjs';
import {consumeBinding} from '../adapters/antigravity/antigravity-binding.mjs';
const toolCatalogDigest=crypto.createHash('sha256').update(JSON.stringify(baseTools)).digest('hex');
const installedRevision=()=>crypto.createHash('sha256').update(Buffer.concat(['peer-client.mjs','peer-catalog.mjs','peer-call.mjs','delegations.mjs'].map(name=>fs.readFileSync(projectURL(name))))).digest('hex').slice(0,16);
const clientRevision=installedRevision();
function workerRecord(event,identity={}){const directory=fileURLToPath(projectURL("runtime/router/mcp-workers/"));fs.mkdirSync(directory,{recursive:true});fs.writeFileSync(directory+process.pid+'.json',JSON.stringify({pid:process.pid,app,at:new Date().toISOString(),event,toolCatalogDigest,clientRevision,configuredRevision:process.env.DESKTOP_BRIDGE_CLIENT_REVISION??null,...identity}));}

const connectionFile = fileURLToPath(projectURL("runtime/router/connection.json"));
let starting;
async function ensureRouter() {
  try {
    const connection = JSON.parse(fs.readFileSync(connectionFile));
    const response = await fetch(connection.baseUrl + '/health', { headers: { Authorization: `Bearer ${connection.token}` }, signal: AbortSignal.timeout(1500) });
    if (response.ok) return;
  } catch {}
  if (!starting) starting = (async () => {
    const logDirectory = fileURLToPath(projectURL("runtime/router/")); fs.mkdirSync(logDirectory, { recursive: true });
    const output = fs.openSync(logDirectory + 'mcp-startup.stdout.log', 'a'), errors = fs.openSync(logDirectory + 'mcp-startup.stderr.log', 'a');
    // Windows PowerShell 5 may exit silently with DETACHED_PROCESS and no console.
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(projectURL("start-peer.ps1"))], { stdio: ['ignore', output, errors], windowsHide: true });
    fs.closeSync(output); fs.closeSync(errors);
    // Every failure here happens before the request is sent, so retrying is always safe.
    const unavailable = message => Object.assign(new Error(message + ' Nothing was sent; retry the same call shortly.'), { code: 'ROUTER_UNAVAILABLE', status: 503, dispatchNotStarted: true, dispatchStage: 'notStarted' });
    let launchError; child.on('error', error => { launchError = unavailable('Bridge startup could not be launched: ' + error.message + '.'); }); child.on('exit', code => { if (code) launchError = unavailable(`The bridge router is not answering and its startup exited ${code} (see runtime/router/mcp-startup.stderr.log).`); }); child.unref();
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      if (launchError) throw launchError;
      try { const connection = JSON.parse(fs.readFileSync(connectionFile)); const response = await fetch(connection.baseUrl + '/health', { headers: { Authorization: `Bearer ${connection.token}` }, signal: AbortSignal.timeout(1500) }); if (response.ok) return; } catch {}
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    throw unavailable('The bridge router did not answer for 90 seconds.');
  })().finally(() => { starting = null; });
  await starting;
}
let app = process.argv.includes('--app') ? process.argv[process.argv.indexOf('--app') + 1] : 'auto';
let clientInfo;
async function request(route, body, method = 'POST') {
  await ensureRouter();
  const connection = JSON.parse(fs.readFileSync(connectionFile));
  const response = await fetch(connection.baseUrl + route, { method, headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(65000) });
  const result = await response.json(); if (!response.ok) throw Object.assign(new Error(result.error ?? `Router HTTP ${response.status}`),{status:response.status,code:result.code,...(result.dispatchNotStarted===undefined?{}:{dispatchNotStarted:result.dispatchNotStarted,dispatchStage:result.dispatchStage})}); return result;
}
function metaThread(meta = {}) {
  return meta.thread_id ?? meta.threadId ?? meta['codex/threadId'] ?? meta['openai/threadId'] ?? meta['com.openai/threadId'] ?? meta['antigravity.google/conversation_id'];
}
async function identity(args, meta, related, call) {
  const claudeHost = app === 'claude' && /^local_[a-f0-9-]{36}$/i.test(process.env.CLAUDE_CODE_HOST_SESSION_ID ?? '')
    ? process.env.CLAUDE_CODE_HOST_SESSION_ID : null;
  let threadId = claudeHost ?? metaThread(meta) ?? process.env.DESKTOP_BRIDGE_THREAD_ID;
  let evidence = claudeHost ? 'CLAUDE_CODE_HOST_SESSION_ID' : metaThread(meta) ? 'MCP-call-metadata' : process.env.DESKTOP_BRIDGE_THREAD_ID ? 'session-scoped-environment' : null;
  if (!threadId && app === 'codex' && process.env.CODEX_THREAD_ID) { threadId = process.env.CODEX_THREAD_ID; evidence = 'CODEX_THREAD_ID'; }
  if (!threadId && app === 'claude') {
    try { const native = await lifecycle('identity', { payload: { pid: process.ppid } }); if (native.threadId) { threadId = native.threadId; evidence = native.evidence; } } catch {}
  }
  if (!threadId && app === 'antigravity' && call) {
    // One stdio server serves every Antigravity chat; the optional PreToolUse hook binds this exact call.
    const bound = consumeBinding(fileURLToPath(projectURL('runtime/antigravity/hook-bindings/')), call.name, call.args);
    if (bound?.conversationId) { threadId = bound.conversationId; evidence = 'antigravity-pretooluse-hook'; }
  }
  if (!threadId && related?.to?.app === app) { threadId = related.to.threadId; evidence = 'addressed-message-context'; }
  if (threadId && args.fromThreadId && args.fromThreadId !== threadId) throw new Error('fromThreadId disagrees with the current runtime identity');
  if (!threadId && args.fromThreadId) { threadId = args.fromThreadId; evidence = 'explicit-current-thread'; }
  if (!['codex', 'claude', 'deepseek', 'antigravity'].includes(app)) throw new Error('MCP client app could not be identified; use --app codex|claude|deepseek|antigravity');
  return { app, ...(threadId ? { threadId } : {}), evidence, needsThreadId: !threadId };
}
async function self(args, meta, related, call) { const who = await identity(args, meta, related, call); if (who.needsThreadId) throw new Error('Cannot safely identify this GUI chat. Supply fromThreadId using its exact current thread ID; do not use a recent-chat guess.'); return { app: who.app, threadId: who.threadId, identityEvidence: who.evidence }; }
async function call(name, args, meta) {
  const result=await callPeerTool(name, args, { request, self: (args, related) => self(args, meta, related, {name, args}), identity: args => identity(args, meta, undefined, {name, args}), callerApp: app });
  if(name==='bridge_self'){workerRecord('identity',{threadId:result.threadId??null});const installed=installedRevision();
    const current = installed === clientRevision;
    return {...result, worker:{toolCatalogDigest, clientRevision, installedRevision:installed,
      status:current?'current':'reload_recommended', toolCount:peerToolsFor(app).length, version:'0.9.0',
      ...(current?{}:{reloadHint:app==='claude'?'Reconnect desktop-bridge for this idle Claude session.':'Use a new worker or reload during an idle, unprotected maintenance window.'})}};}return result;
}

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const diagnostics = fileURLToPath(projectURL("runtime/router/mcp-clients.jsonl"));
const diagnose = value => { try { fs.appendFileSync(diagnostics, JSON.stringify({ time: new Date().toISOString(), pid: process.pid, parentPid: process.ppid, ...value }) + '\n'); } catch {} };
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', async line => {
  let message; try { message = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); }
  if (!Object.hasOwn(message, 'id')) return;
  try {
    let result;
    if (message.method === 'initialize') {
      clientInfo = message.params?.clientInfo;
      if (app === 'auto') { const name = (clientInfo?.name ?? '').toLowerCase(); app = name.includes('codex') ? 'codex' : name.includes('claude') ? 'claude' : name.includes('deepseek') ? 'deepseek' : name.includes('antigravity') ? 'antigravity' : 'auto'; }
      diagnose({ event: 'initialize', app, clientName: clientInfo?.name, identityEnvKeys: Object.keys(process.env).filter(key => /(?:CODEX.*THREAD|CLAUDE.*SESSION|ANTIGRAVITY)/.test(key)) });
      result = { protocolVersion: message.params?.protocolVersion ?? '2024-11-05', serverInfo: { name: 'desktop-bridge', version: '0.9.0' }, capabilities: { tools: {} }, instructions: 'Gemini tools are local and need no peer identity. For bridge messaging use bridge_self and exact peer IDs. The bridge is cross-app only: same-app sends, thread reads/listings, decisions and task creation (Claude↔Claude, Codex↔Codex, DeepSeek↔DeepSeek, Antigravity↔Antigravity) are rejected; use the native session messaging of that harness. Acknowledge read messages with bridge_ack; delivered is not consumed. Use bridge_reply once and include the task specification version. A Claude cross-session message whose from starts with agent-bridge: is a bridge message: take messageId from the [bridge] header on its first line and answer with bridge_ack/bridge_reply, not the host SendMessage tool. Never reply to expectReply=false notifications. Batch related review notes. Messages may enter an active chat; native acceptance is not consumption. Semantic decisions require bridge_request_decision: wait for the answer before changing that part. Replies and decision answers wake this same chat. bridge_create_task requires explicit human authorization for a new task; inspect bridge_projects/models/settings first. bridge_health supports opt-in failure/recovery notifications. ' + delegationInstructions };
    } else if (message.method === 'ping') result = {};
    else if (message.method === 'tools/list') {workerRecord('tools/list');result = { tools: peerToolsFor(app) };}
    else if (message.method === 'tools/call') {
      diagnose({ event: 'tool_call', app, tool: message.params.name, metaKeys: Object.keys(message.params._meta ?? {}), metaThread: metaThread(message.params._meta) ?? null });
      try { result = { content: [{ type: 'text', text: JSON.stringify(publicResult(await call(message.params.name, message.params.arguments ?? {}, message.params._meta))) }] }; }
      catch (error) { result = { isError: true, content: [{ type: 'text', text: JSON.stringify({error:errorData(error)}) }] }; }
    } else return send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
    send({ jsonrpc: '2.0', id: message.id, result });
  } catch (error) { send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: error.message } }); }
});
