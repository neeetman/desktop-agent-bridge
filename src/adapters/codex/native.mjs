import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {codexModelCatalog,resolveSelection,matchRegisteredCwd} from '../../core/collaboration.mjs';
import policy from '../../core/execution-policy.cjs';
import answerLib from '../../core/answer-gate.cjs';
import {registeredLocation} from '../../core/worktree-location.mjs';
import {ensureExecution,executionRpc} from './codex-execution.mjs';
import {withCapability,compatError} from '../../compat/compatibility.mjs';
import {checkExecutionOperation,limitedExecution} from '../../compat/capability-checks.mjs';
import {ensureWindow} from './codex-window.mjs';

const run = promisify(execFile);
export const MAX_FRAME = 8 * 1024 * 1024;

export function frame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MAX_FRAME) throw new Error('Frame exceeds 8 MiB');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

export class FrameReader {
  buffer = Buffer.alloc(0);
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE();
      if (length === 0 || length > MAX_FRAME) throw new Error('Invalid frame length');
      if (this.buffer.length < 4 + length) break;
      messages.push(JSON.parse(this.buffer.subarray(4, 4 + length).toString('utf8')));
      this.buffer = this.buffer.subarray(4 + length);
    }
    return messages;
  }
}

export async function discoverToolPipe() {
  if (process.env.CODEX_APP_TOOLS_PIPE_PATH) return process.env.CODEX_APP_TOOLS_PIPE_PATH;
  if (process.platform !== 'win32') throw new Error('Set CODEX_APP_TOOLS_PIPE_PATH on this platform');
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command',
    "@(Get-ChildItem -LiteralPath '\\\\.\\pipe\\' | Where-Object Name -like 'codex-app-tools-*' | Select-Object -ExpandProperty Name) | ConvertTo-Json -Compress"], { windowsHide: true });
  const value = JSON.parse(stdout.trim() || '[]');
  const paths = Array.isArray(value) ? value : [value];
  if (paths.length !== 1) throw new Error(`Expected one desktop tool pipe, found ${paths.length}; specify --pipe`);
  return `\\\\.\\pipe\\${paths[0]}`;
}

export class PipeRpc extends EventEmitter {
  pending = new Map();
  socket = null;
  connecting = null;
  constructor(path, mode = 'tools') { super(); this.path = path; this.mode = mode; }
  async connect() {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      if (this.resolvePath) this.path = await this.resolvePath();
      return new Promise((resolve, reject) => {
      const reader = new FrameReader();
      const socket = net.connect(this.path);
      const timer = setTimeout(() => socket.destroy(new Error('Pipe connection timeout')), 5000);
      socket.on('connect', () => { clearTimeout(timer); this.socket = socket; resolve(); });
      socket.on('data', chunk => {
        try { for (const message of reader.push(chunk)) this.receive(message); }
        catch (error) { socket.destroy(error); }
      });
      socket.on('error', error => { clearTimeout(timer); reject(error); this.emit('transportError', error); });
      socket.on('close', () => {
        if (this.socket === socket) this.socket = null;
        for (const [id,pending] of this.pending) if(pending.socket===socket) { clearTimeout(pending.timer); this.pending.delete(id); pending.reject(new Error('Desktop pipe closed; operation outcome may be unknown')); }
        this.emit('disconnect');
      });
      });
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }
  receive(message) {
    const id = this.mode === 'ipc' ? message.requestId : message.id;
    const pending = this.pending.get(id);
    if (pending && (this.mode !== 'ipc' || message.type === 'response')) {
      this.pending.delete(id); clearTimeout(pending.timer);
      if (message.error || message.resultType === 'error') pending.reject(new Error(typeof message.error === 'string' ? message.error : JSON.stringify(message.error)));
      else pending.resolve(message.result);
      return;
    }
    if (this.mode === 'ipc' && message.type === 'client-discovery-request') {
      this.socket?.write(frame({ type: 'client-discovery-response', requestId: message.requestId, response: { canHandle: false } }));
      return;
    }
    this.emit('notification', message);
  }
  async request(method, params = {}, timeoutMs = 30000, extra = {}) {
    // Without a connection nothing was sent, so the caller may keep the request queued.
    try { await this.connect(); }
    catch (error) { throw Object.assign(new Error(`Codex's tool pipe is not reachable yet (${error.message}); nothing was sent`), { code: 'APP_NOT_RUNNING', status: 503, dispatchNotStarted: true }); }
    const id = crypto.randomUUID();
    const message = this.mode === 'ipc'
      ? { type: 'request', requestId: id, sourceClientId: this.clientId ?? 'initializing-client', method, params, version: 0, timeoutMs, ...extra }
      : { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Native request timeout: ${method}; outcome unknown, do not retry a mutation blindly`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, socket:this.socket });
      this.socket.write(frame(message), error => {
        if (error && this.pending.delete(id)) { clearTimeout(timer); reject(error); }
      });
    });
  }
  close() { this.socket?.destroy(); }
}

export function unwrapTool(result) {
  const blocks = result.contentItems ?? result.content ?? [];
  const text = blocks.filter(block => typeof block.text === 'string').map(block => block.text).join('\n');
  // An explicit native failure (for example "Could not determine whether Codex thread
  // ... exists. Unavailable or failed hosts: durable") concerns that one call, never
  // the tool contract, even when its text happens to be JSON.
  if (result.success === false) throw Object.assign(new Error(text || 'Native tool reported failure'), {code: 'NATIVE_TOOL_FAILED'});
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(text || 'Native tool returned no JSON result'); }
  if (result.isError === true || result.error) throw new Error(text || JSON.stringify(result.error));
  return data;
}

export const isDeliverableCodexRemoteHost = hostId =>
  typeof hostId === 'string' && /^(?:remote-control|ssh|wsl):/.test(hostId);

// A connected remote host answers in milliseconds; one that does not must not hold up the local chats.
const REMOTE_LIST_TIMEOUT_MS = 8000;

// The message IDs of a bridge input as Codex stores it: a user message, or the output of its
// own send_message_to_thread. Other outputs (a command that printed a log) are not evidence.
export function bridgeInputIds(item) {
  const own = item?.type === 'functionCallOutput' && item.namespace === 'codex_app' && item.name === 'send_message_to_thread';
  if (!own && item?.type !== 'userMessage') return [];
  const texts = [];
  const collect = value => { if (typeof value === 'string') texts.push(value); else if (value && typeof value === 'object') Object.values(value).forEach(collect); };
  collect(own ? item.output : item);
  for (const text of texts) {
    const match = /^(?:<codex_delegation>[\s\S]*?<input>)?\s*\[bridge (\{.*\})\]\s*$/m.exec(text);
    if (!match) continue;
    try { const header = JSON.parse(match[1]); return [header.messageId, ...(Array.isArray(header.messageIds) ? header.messageIds : [])].filter(id => typeof id === 'string'); } catch {}
  }
  return [];
}
export class DesktopTools {
  constructor(pipe, callerThread, {executionRuntime,guardRuntime=withCapability,windowGuard=ensureWindow} = {}) {
    if (!callerThread) throw new Error('Set --caller-thread or CODEX_THREAD_ID to the dispatcher chat ID');
    this.rpc = new PipeRpc(pipe);
    if (!pipe) this.rpc.resolvePath = discoverToolPipe;
    this.callerThread = callerThread;
    this.executionRuntime = executionRuntime ?? {ensureExecution,executionRpc};
    this.guardRuntime=guardRuntime;
    this.windowGuard=windowGuard;
    this.threadHosts = new Map();
  }
  cacheThreadList(value) {
    for (const list of [value?.pinnedThreads, value?.threads]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item?.id && typeof item.hostId === 'string' && item.hostId) this.threadHosts.set(item.id, item.hostId);
      }
    }
  }
  // The default "recent" list builds the whole sidebar: it pages through every stored chat
  // and waits for every host, so with hundreds of chats it takes 15 s or never answers.
  // "history" returns one page of one host with the same rows. Builds without it keep "recent".
  // In history mode a hostId limits the query to that one host.
  // The console opts into a strict scope. Do not change the delivery cache
  // while browsing or let a legacy combined sidebar query contact other hosts.
  async listRecent(invokeTool, {hostId: only, threadScope, ...args} = {}) {
    if (this.historyList === undefined) {
      const {tools} = await this.rpc.request('tools/list', {threadStartKind: 'all'});
      const modes = tools?.find(item => item.name === 'list_threads')?.inputSchema?.properties?.mode?.enum;
      this.historyList = Array.isArray(modes) && modes.includes('history');
    }
    if (!this.historyList) {
      if (threadScope) throw compatError('CAPABILITY_UNSUPPORTED', 'This desktop cannot list Codex chats by host');
      const value = await invokeTool('list_threads', args);
      this.cacheThreadList(value);
      return value;
    }
    const limit = args.limit ?? 50;
    const page = async (hostId, timeoutMs) => {
      const {threads} = await invokeTool('list_threads', {mode: 'history', hostId, limit}, timeoutMs);
      if (!Array.isArray(threads)) throw compatError('CONTRACT_MISMATCH', 'Native list_threads history response changed');
      return threadScope ? threads.filter(thread => thread?.hostId === hostId) : threads;
    };
    if (only) {
      const threads = await page(only);
      if (!threadScope) this.cacheThreadList({threads});
      return {pinnedThreads: [], threads};
    }
    const unavailableHosts = [], remoteOnly = threadScope === 'remote';
    let remoteHostIds;
    const remotes = async () => {
      let hosts;
      try {
        hosts = (await invokeTool('list_hosts', {}, REMOTE_LIST_TIMEOUT_MS)).hosts;
        if (remoteOnly && !Array.isArray(hosts)) throw Error('Host list unavailable');
        hosts ??= [];
      }
      catch (error) { unavailableHosts.push({hostId: null, error: error.message}); return []; }
      const ids = hosts.map(host => host.hostId).filter(isDeliverableCodexRemoteHost);
      remoteHostIds = remoteOnly ? [...new Set(ids)].slice(0, 50) : ids;
      const pages = await Promise.all(remoteHostIds.map(hostId =>
        page(hostId, REMOTE_LIST_TIMEOUT_MS).catch(error => { unavailableHosts.push({hostId, error: error.message}); return []; })));
      return pages.flat();
    };
    const [local, remote] = await Promise.all([remoteOnly ? [] : page('local'), remotes()]);
    const threads = [...local, ...remote].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    if (!threadScope) this.cacheThreadList({threads});
    if (remoteOnly) return {pinnedThreads: [], threads: threads.slice(0, limit), remoteHostIds: remoteHostIds ?? [], unavailableHosts,
      coverage: 'One page of recent unarchived Codex chats from up to 50 connected remote hosts.'};
    return {pinnedThreads: [], threads: threads.slice(0, limit), ...unavailableHosts.length ? {unavailableHosts} : {},
      coverage: 'Filters apply to the most recently updated unarchived Codex chats on this machine and its connected remote hosts; this is not an exhaustive historical search.'};
  }
  resolveThreadHostId(threadId, hostId = 'local') {
    if ((!hostId || hostId === 'local') && threadId && this.threadHosts.has(threadId)) return this.threadHosts.get(threadId);
    return hostId || 'local';
  }
  async listTools() { return this.guardRuntime('codex','read',async()=>{const value=await this.rpc.request('tools/list', { threadStartKind: 'all' });if(!Array.isArray(value.tools))throw compatError('CONTRACT_MISMATCH','Native tools/list contract changed');return value.tools;}); }
  async listModels(){
    const tool=(await this.listTools()).find(item=>item.name==='create_thread');
    const description=tool?.inputSchema?.properties?.model?.description??'';
    let cached;
    if(!/\bsupported reasoning efforts:/i.test(description)){
      const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
      try{cached=JSON.parse(fs.readFileSync(path.join(home,'models_cache.json'),'utf8'))?.models;}catch{}
    }
    return codexModelCatalog(description,cached);
  }
  executionCapabilities(){const config=policy.readSettings();return {sandboxModes:['workspace-write','read-only','danger-full-access'],fullAccess:{sandboxMode:'danger-full-access',defaultApprovalPolicy:'never',writableRoots:'omit; full access is unrestricted'},permissionUpdates:'explicit; managed idle Codex threads only; pending approvals rejected',defaultSandboxMode:config.defaultSandboxMode??'workspace-write',approvalPolicies:['on-request','untrusted','never','on-failure'],allowedWritableRoots:config.allowedWritableRoots,executionPolicySettingsFile:policy.settingsFile(),executionPolicyPersistence:'per-thread; revalidated before every bridge wake',cwdPolicy:'registered-project-or-verified-git-worktree'};}
  async setPermissions(threadId,input){await this.checkExecutionReady();return this.executionRuntime.executionRpc('set_permissions',{threadId,policy:input});}
  async preflightDispatch(input){await this.guardRuntime('codex','send',async()=>{});if(input.threadId&&this.isExecutionManaged(input.threadId)&&!(input.peerNotification===true&&input.callbackMode==='peer'))await this.checkExecutionReady();}
  // Deliver into the existing execution context without preparing a new turn or
  // changing permissions/model. Native send owns active-turn steering semantics.
  async sendNotification(args){return this.rawCall('send_message_to_thread',args);}
  isExecutionManaged(threadId){return !!policy.loadState().threads[threadId];}
  async prepareExecution(execution,{threadId}={}){
    if(threadId)return execution;
    const executionPolicy=policy.validate(execution);
    let projects;
    if(execution.cwd||execution.target.type==='project')projects=(await this.call('list_projects',{})).projects;
    if(execution.cwd){
      let exists=false;try{exists=path.isAbsolute(execution.cwd)&&fs.statSync(execution.cwd).isDirectory();}catch{}
      if(!exists)throw Object.assign(new Error(`cwd must be an existing absolute directory: ${execution.cwd}; no session was created`),{status:400});
      const location=await registeredLocation(projects,execution.cwd,execution.target.type==='project'?execution.target.projectId:null);
      execution.cwd=location.cwd;execution.location=location;execution.target={type:'project',projectId:location.projectId,environment:{type:'local'}};
    }
    else if(execution.target.type==='project'){const project=projects.find(row=>row.projectId===execution.target.projectId);if(!project)throw Object.assign(new Error('Registered project not found'),{status:400});execution.cwd=policy.canonicalDirectory(project.path);}
    if(execution.model)execution.model=resolveSelection(await this.listModels(),execution.model,execution.effort);
    execution.executionPolicy=executionPolicy;
    await this.guardRuntime('codex','execution',async selection=>{
      if(limitedExecution(selection.profile))checkExecutionOperation(selection.effectiveCapabilities??selection.profile.capabilities,'create',executionPolicy,executionPolicy?.sandboxMode==='danger-full-access'&&policy.readSettings().allowFullAccess===true);
    });
    // Resolve compatibility before bridge.mjs reserves an idempotency record.
    await this.checkExecutionReady();
    return execution;
  }
  async readWaiting(threadId){await this.checkExecutionReady();return this.executionRuntime.executionRpc('waiting',{threadId});}
  async answerWaiting(threadId,input){await this.checkExecutionReady();return answerLib.submitted(this.executionRuntime.executionRpc('answer',{answer:{...input,threadId}}));}
  async checkExecutionReady(){
    try{return await this.executionRuntime.ensureExecution();}
    catch(error){throw Object.assign(error,{status:503,code:error.code??'EXECUTION_PREFLIGHT_FAILED',dispatchNotStarted:true});}
  }
  async readSettings(threadId, hostId = 'local') {
    if(this.isExecutionManaged(threadId))return this.guardRuntime('codex','read',async selection=>{
      if(limitedExecution(selection.profile))return this.readSettingsGuarded(threadId,hostId);
      return this.guardRuntime('codex','settings',()=>this.readSettingsGuarded(threadId,hostId));
    });
    return this.guardRuntime('codex','settings',()=>this.readSettingsGuarded(threadId,hostId));
  }
  async readSettingsGuarded(threadId, hostId = 'local') {
    if(policy.loadState().threads[threadId]){
      await ensureExecution();const native=await executionRpc('read',{threadId});if(!native.loaded)throw Object.assign(new Error('Native execution state is not loaded; wake this managed thread to restore it'),{status:503});
      return {settings:{model:native.model,reasoningEffort:native.reasoningEffort,cwd:native.cwd,sandboxMode:native.sandboxMode,writableRoots:native.writableRoots,approvalPolicy:native.approvalPolicy,permissionScope:native.permissionScope,nextTurnPermissions:native.nextTurnPermissions,executionSource:native.source},nativeExecution:native};
    }
    if (process.platform !== 'win32') throw new Error('Desktop settings IPC is only implemented on Windows');
    if (!this.settingsRpc) {
      this.settingsRpc = new PipeRpc('\\\\.\\pipe\\codex-ipc', 'ipc');
      this.settingsRpc.on('transportError', () => {});
    }
    if (!this.settingsRpc.socket || this.settingsRpc.socket.destroyed) {
      const init = await this.settingsRpc.request('initialize', { clientType: 'external-gui-bridge' }, 5000);
      this.settingsRpc.clientId = init.clientId;
    }
    const effectiveHostId = this.resolveThreadHostId(threadId, hostId);
    const result=await this.settingsRpc.request('thread-follower-read-model-settings', { conversationId: threadId }, 5000,
      effectiveHostId === 'local' ? { version: 1 } : { version: 2, hostId: effectiveHostId });
    try{const snapshot=await this.call('read_thread',{threadId,hostId:effectiveHostId,turnLimit:1,maxOutputCharsPerItem:128});return {...result,settings:{...result.settings,cwd:snapshot.thread?.cwd??null}};}catch{return result;}
  }
  async call(tool, args, timeoutMs = 45000) {
    if(tool==='create_thread'&&args.executionPolicy){
      await this.checkExecutionReady();const created=await this.executionRuntime.executionRpc('create',{args:{...args.executionPolicy,requestId:args.requestId,cwd:args.cwd,title:args.title,projectId:args.target.type==='project'?args.target.projectId:undefined,model:args.model,effort:args.thinking}});
      try{
      const visible=await this.rawCall('read_thread',{threadId:created.threadId,hostId:'local',turnLimit:1});if(args.cwd&&path.resolve(visible.thread.cwd).toLowerCase()!==path.resolve(args.cwd).toLowerCase())throw new Error('Native cwd readback mismatch; first model turn was not dispatched');
      await this.executionRuntime.executionRpc('prepare',{threadId:created.threadId});
      await this.rawCall('send_message_to_thread',{threadId:created.threadId,hostId:'local',prompt:args.prompt,...args.model?{model:args.model}:{},...args.thinking?{thinking:args.thinking}:{}});
      return {threadId:created.threadId,hostId:'local',executionManaged:true};
      }catch(error){throw Object.assign(error,{dispatchNotStarted:false,dispatchStage:'sent',createdThreadId:created.threadId});}
    }
    if(tool==='send_message_to_thread'&&policy.loadState().threads[args.threadId]){await this.checkExecutionReady();await this.executionRuntime.executionRpc('prepare',{threadId:args.threadId});}
    return this.rawCall(tool,args,timeoutMs);
  }
  async archiveThread(threadId, archived = true, hostId = 'local') {
    return this.rawCall('set_thread_archived', {source: 'codex', threadId, hostId, archived});
  }
  // Read-only: is a bridge message with one of these IDs already in the chat? Used after a
  // send whose answer never came. Only true proves anything; false leaves the outcome unknown.
  async findDeliveredInput({threadId, hostId = 'local', messageIds, since, maxReads = 30}) {
    const seconds = value => typeof value === 'number' ? value : Date.parse(value) / 1000;
    const from = since / 1000 - 60, options = {threadId, hostId, includeOutputs: true, maxOutputCharsPerItem: 4000};
    const matches = items => (items ?? []).some(item => bridgeInputIds(item).some(id => messageIds.includes(id)));
    let reads = 0, cursor;
    while (reads < maxReads) {
      const page = await this.rawCall('read_thread', {...options, turnLimit: 10, ...(cursor ? {cursor} : {})}); reads++;
      for (const turn of page.turns) {
        if (matches(turn.items)) return true;
        let itemCursor = turn.nextItemCursor;
        while (itemCursor && reads < maxReads) {
          const rest = await this.rawCall('read_thread', {...options, itemCursor, itemLimit: 100}); reads++;
          if (matches(rest.items)) return true;
          itemCursor = rest.nextItemCursor;
        }
        // Newest first: every later row started even earlier.
        if (seconds(turn.startedAt) < from) return false;
      }
      cursor = page.page?.nextCursor;
      if (!cursor) return false;
    }
    return false;
  }
  async rawCall(tool,args,timeoutMs=45000){
    if(!['list_projects','list_threads','list_archived_threads','read_thread','create_thread','send_message_to_thread','set_thread_archived'].includes(tool))throw compatError('CAPABILITY_UNSUPPORTED','Unknown native tool is not allowed by the bridge contract');
    const capability=tool==='set_thread_archived'?'archive':['create_thread','send_message_to_thread'].includes(tool)?'send':'read';
    return this.guardRuntime('codex',capability,async selection=>{
    if(tool==='create_thread' && (selection.profile?.coreApiVersion===2||['messaging-verified','interface-verified'].includes(selection.profile?.evidence?.stage)))throw compatError('CAPABILITY_UNSUPPORTED','Generated profiles require validated managed creation');
    if(this.nativeGeneration&&this.nativeGeneration!==selection.binding?.generation){this.rpc.close();this.settingsRpc?.close();this.nativeSchema=null;this.nativeSchemas=null;this.historyList=undefined;}
    this.nativeGeneration=selection.binding?.generation;
    // Codex completes chat tools only while its window is open: reads and archives fail fast, sends reopen it.
    await this.windowGuard(selection.runningBuild,{reopen:capability==='send'});
    if(['send','archive'].includes(capability)){
      this.nativeSchemas??=new Set();
      const schemaKey=`${selection.binding?.activationEpoch}:${tool}`;
      if(!this.nativeSchemas.has(schemaKey)){
        const declaration=await this.rpc.request('tools/list',{threadStartKind:'all'});
        if(!Array.isArray(declaration.tools)||!declaration.tools.some(item=>item.name===tool&&item.inputSchema?.type==='object'))throw compatError('CONTRACT_MISMATCH','Native write-tool schema is unavailable');
        this.nativeSchemas.add(schemaKey);
        this.nativeSchema=selection.binding?.activationEpoch;
      }
    }
    if (['read_thread', 'send_message_to_thread', 'set_thread_archived'].includes(tool) && args?.threadId) {
      const resolvedHost = this.resolveThreadHostId(args.threadId, args.hostId);
      if (resolvedHost !== args.hostId) args = { ...args, hostId: resolvedHost };
    }
    const invokeTool = async (toolName, toolArgs, callTimeoutMs = timeoutMs) => unwrapTool(await this.rpc.request('tools/call', {
      callerSource: 'codex', namespace: 'codex_app', hostId: 'local',
      threadId: this.callerThread, turnId: 'external-gui-bridge', callId: crypto.randomUUID(),
      tool: toolName, arguments: toolArgs,
    }, callTimeoutMs));
    let value;
    try {
      value = tool === 'list_threads' ? await this.listRecent(invokeTool, args) : await invokeTool(tool, args);
    } catch (error) {
      if (tool === 'read_thread' && (!args?.hostId || args.hostId === 'local') && args?.threadId && /No Codex thread found for threadId:/i.test(error.message ?? '')) {
        try {
          await this.listRecent(invokeTool, { limit: 50 });
        } catch {}
        const discoveredHost = this.threadHosts.get(args.threadId);
        if (discoveredHost && discoveredHost !== 'local') {
          args = { ...args, hostId: discoveredHost };
          try { value = await invokeTool(tool, args); }
          catch (retryError) { error = retryError; }
        }
      }
      if (!value) {
        if (tool === 'send_message_to_thread' && /no rollout found for thread id/i.test(error.message ?? '')) {
          throw Object.assign(error, {status: 400, code: 'REMOTE_THREAD_READ_ONLY', dispatchNotStarted: true, dispatchStage: 'notStarted'});
        }
        if (tool === 'read_thread' && /No Codex thread found for threadId:/i.test(error.message ?? '')) {
          throw Object.assign(error, {status: 404, code: 'THREAD_NOT_FOUND', dispatchNotStarted: true, dispatchStage: 'notStarted'});
        }
        throw error;
      }
    }
    // A page of one turn's items has its own shape: no thread, no turns.
    if (tool === 'read_thread' && args.itemCursor) {
      if (!Array.isArray(value.items)) throw Object.assign(new Error('Native read_thread returned no item page'), {code: 'THREAD_READ_FAILED', status: 502});
      return value;
    }
    if (tool === 'read_thread') {
      if (!value.thread || !Array.isArray(value.turns)) {
        // A reply that only reports an error is about this chat; only an unexplained
        // shape change counts as a contract mismatch that blocks every Codex read.
        const reported = value?.error ?? value?.message;
        if (!value?.thread && reported) throw Object.assign(new Error(typeof reported === 'string' ? reported : JSON.stringify(reported)), {code: 'THREAD_READ_FAILED', status: 502});
        throw compatError('CONTRACT_MISMATCH', 'Native read_thread response changed');
      }
      if (value.thread.id && typeof value.thread.hostId === 'string' && value.thread.hostId) this.threadHosts.set(value.thread.id, value.thread.hostId);
    }
    return value;
    },{recoverRead:tool==='read_thread'});
  }
  close() { this.rpc.close(); this.settingsRpc?.close(); }
}
