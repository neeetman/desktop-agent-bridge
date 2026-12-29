import {projectURL} from "../../lib/paths.mjs";
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {withCapability} from '../../compat/compatibility.mjs';
import {DELEGATION_NOTICE_LEAD} from '../../mcp/delegations.mjs';
import answerLib from '../../core/answer-gate.cjs';
import claudeAnswer from './claude-answer.cjs';
import {ClaudeHistory, startsTurn, archivedTurn, noteHistorySize, deliveryMark} from './claude-history.mjs';

const answers = claudeAnswer(answerLib);

// Host prompts of the Claude desktop that stop a chat until its person answers (19.39161.4).
const CLAUDE_PENDING_PROMPTS = ['pendingRefusalFallbackPrompt', 'pendingAutoModeServerFallbackPrompt', 'pendingSendToProjectRemoteControlOffer', 'pendingLanyardConsent', 'pendingViolinBowPrompt', 'pendingCwdTrustPrompt'];
const clip = (value, max = 300) => typeof value === 'string' && value.trim() ? value.trim().replace(/\s+/g, ' ').slice(0, max) : undefined;
const defined = value => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
// Whether a Claude chat waits for its person, read from its session view (docs/research/native-messaging.md §7).
// Shows a question's own text and choices, and only the tool name and title of an approval: never
// its input, which can hold commands or file contents. Unknown shapes give no hint.
export function claudeAwaiting(session) {
  const requests = Array.isArray(session?.pendingToolPermissions) ? session.pendingToolPermissions.filter(item => item && typeof item === 'object') : [];
  const asking = requests.find(item => item.toolName === 'AskUserQuestion' || /(^|[:_])elicitation/i.test(item.toolName ?? ''));
  if (asking) {
    const first = Array.isArray(asking.input?.questions) ? asking.input.questions[0] : null;
    const options = Array.isArray(first?.options) ? first.options.map(option => clip(option?.label, 80)).filter(Boolean).slice(0, 8) : [];
    return defined({ kind: 'input', question: clip(first?.question) ?? clip(asking.title), options: options.length ? options : undefined });
  }
  if (requests.length) return defined({ kind: 'approval', tool: clip(requests[0].toolName, 80), title: clip(requests[0].title) ?? clip(requests[0].description) });
  const prompt = CLAUDE_PENDING_PROMPTS.find(key => session?.[key]);
  if (prompt) return { kind: 'approval', prompt: prompt.replace(/^pending/, '').replace(/Prompt$/, '') };
  const running = session?.isRunning || session?.turnRunning;
  // The closing question a turn ends on, with its reply buttons (answerBox: ask, actions[].label).
  // It stays while the next turn runs, so it counts only once the turn has ended.
  const box = session?.answerBox;
  if (!running && box && typeof box === 'object' && clip(box.ask)) {
    const options = Array.isArray(box.actions) ? box.actions.map(action => clip(action?.label, 80)).filter(Boolean).slice(0, 8) : [];
    return defined({ kind: 'input', question: clip(box.ask), options: options.length ? options : undefined });
  }
  const summary = session?.postTurnSummary;
  if (!running && ['blocked', 'need_input'].includes(summary?.status_category))
    return defined({ kind: 'input', question: clip(summary.needs_action) ?? clip(summary.status_detail) });
  return null;
}

const SERVER_SESSION = /^session_\w{6,120}$/;
// The server id of a chat. One whose Remote Control was turned off only keeps it in the list, newest
// last. The app finds the chat by either field and treats the prefixes cse_ and session_ as the same.
const serverSession = x => [x.bridgeSessionId, Array.isArray(x.bridgeSessionIds) ? x.bridgeSessionIds.at(-1) : undefined]
  .map(id => typeof id === 'string' ? id.replace(/^cse_/, 'session_') : '').find(id => SERVER_SESSION.test(id));

// A turn that ends on a question in plain text, with no buttons, leaves no answer box: Claude files
// it as review_ready. Its last line is the question when it ends with a question mark.
export function closingQuestion(messages, whole = false) {
  const last = [...(messages ?? [])].reverse().find(row => row?.type === 'assistant' && Array.isArray(row.message?.content) && row.message.content.some(item => item?.type === 'text'));
  const text = last?.message.content.filter(item => item?.type === 'text').map(item => item.text).join('\n') ?? '';
  const line = text.split(/\r?\n/).map(row => row.replace(/[*_`#>]+/g, '').trim()).filter(Boolean).at(-1);
  return line && /[?？]$/.test(line) ? (whole ? line : clip(line)) : undefined;
}
const QUESTION_LOOKUPS = 6;

export class ClaudeNative {
  constructor(connectionFile = fileURLToPath(projectURL("runtime/claude-relay/connection.json"))) {
    this.connectionFile = connectionFile;
  }
  async request(method, args = []) {
    const connection = JSON.parse(fs.readFileSync(this.connectionFile, 'utf8'));
    const response = await fetch(`${connection.baseUrl}/rpc`, { method: 'POST', headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ method, args }), signal: AbortSignal.timeout(65000) });
    // The relay answers chunked, so content-length is absent. Measure the payload
    // itself, otherwise the pager never learns a page's cost and never grows.
    const payload = await response.text();
    const body = JSON.parse(payload);
    if (!response.ok || body.error) throw Object.assign(new Error(body.error ?? `Native relay HTTP ${response.status}`), {status:response.status, code:body.code, dispatchNotStarted:body.dispatchNotStarted});
    if(method==='getTranscriptPage'||method==='getTranscriptTail')
      noteHistorySize(body.result,Buffer.byteLength(payload));
    return body.result;
  }
}

export function claudeTurns(messages, session) {
  const turns = []; let current;
  for (const row of messages) {
    if(row.isSidechain)continue;
    const content = row.message?.content;
    if (startsTurn(row)) {
      if(current?.status==='inProgress'){
        if(current.items.some(item=>item.phase==='final_answer')){
          current.status='completed';current.completedAt=current.finalMessageAt;current.completionEvidence='native-final-message-before-next-user';
        }else{
          current.status='interrupted';current.completedAt=row.timestamp;current.completionEvidence='native-next-user-before-final';current.supersededByTurnId=row.uuid;current.error='A subsequent native user input superseded this tracked input before its standalone final answer';
        }
      }
      current = { id: row.uuid, status: 'inProgress', items: [], startedAt: row.timestamp };
      turns.push(current);
    }
    if (!current) continue;
    if (row.type === 'assistant' && Array.isArray(content)) {
      const text = content.filter(item => item.type === 'text').map(item => item.text).join('\n');
      if (text) current.items.push({ id: row.uuid, type: 'agentMessage', text, phase: row.message.stop_reason === 'end_turn' ? 'final_answer' : 'commentary' });
      if(text&&row.message.stop_reason==='end_turn')current.finalMessageAt=row.timestamp;
    }
    if (row.type === 'result') {
      current.status = row.is_error || row.subtype?.startsWith('error') ? 'failed' : 'completed';
      current.completedAt = row.timestamp;
      if (row.result && !current.items.some(item => item.phase === 'final_answer')) current.items.push({ id: row.uuid, type: 'agentMessage', text: row.result, phase: 'final_answer' });
      if (current.status === 'failed') current.error = row.errors ?? row.result ?? row.subtype;
    }
  }
  if (current?.status === 'inProgress' && !session.turnRunning && !session.isRunning && current.items.some(item => item.phase === 'final_answer')) current.status = 'completed';
  return turns;
}

const APP_LABELS = {codex: 'Codex', claude: 'Claude', deepseek: 'DeepSeek', antigravity: 'Antigravity'};
const sanitizeName = value => {
  const text = String(value).replace(/\s/gu, ' ').replace(/["<>\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/gu, '').replace(/ {2,}/g, ' ').trim();
  const points = [...text];
  return points.length > 64 ? points.slice(0, 63).join('') + '\u2026' : text;
};
// A router peer input that may go through Claude's own cross-session delivery: a local
// chat, a well-formed [bridge] header, and no owner delegation (the host's peer framing
// says such a message carries no user authority, so delegated messages keep the user path).
export function peerDelivery(args) {
  if ((args.hostId ?? 'local') !== 'local' || typeof args.prompt !== 'string') return null;
  const lines = args.prompt.split('\n');
  const match = /^\[bridge (\{.+\})\]$/.exec(lines[0] ?? '');
  if (!match || (lines[1] ?? '').startsWith(DELEGATION_NOTICE_LEAD)) return null;
  let header; try { header = JSON.parse(match[1]); } catch { return null; }
  if (header.deliveryMode === 'remote-control' || typeof header.messageId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(header.messageId)) return null;
  const at = typeof header.from === 'string' ? header.from.indexOf(':') : -1;
  const app = at > 0 ? header.from.slice(0, at) : '', thread = at > 0 ? header.from.slice(at + 1) : '';
  const from = `agent-bridge:${app}:${thread}`;
  if (!APP_LABELS[app] || !/^agent-bridge:[a-z][a-z0-9-]{0,31}:[A-Za-z0-9._:@-]{1,200}$/.test(from) || !/^local_[A-Za-z0-9-]{1,100}$/.test(args.threadId ?? '')) return null;
  const short = thread.replace(/^(?:local_|session_)/, '').slice(0, 8);
  const name = sanitizeName([APP_LABELS[app], header.fromNode ? header.fromNodeName ?? header.fromNode : null, short].filter(Boolean).join(' · '));
  return {threadId: args.threadId, from, name, body: args.prompt, messageId: `agent-bridge-${header.messageId}`};
}
// Map Claude's own delivery outcome onto the bridge's: accepted (delivered or queued,
// a hold included), unknown (never resent), or not delivered (never retried on another path).
export function peerOutcome(result) {
  if (['delivered', 'queued'].includes(result?.delivery)) return {accepted: true, transport: 'claude-peer', delivery: result.delivery};
  if (result?.delivery === 'undelivered') {
    const refused = result.reasonCode === 'refused';
    throw Object.assign(new Error(`Claude did not take the peer message${result.reasonCode ? ` (${result.reasonCode})` : ''}: ${result.reason ?? 'no reason given'}`), {
      code: refused ? 'PEER_REFUSED' : result.reasonCode === 'archived' ? 'THREAD_NOT_FOUND' : 'PEER_UNDELIVERED', status: refused ? 403 : 409,
      dispatchNotStarted: true, dispatchStage: 'notStarted', nativeDelivery: result,
    });
  }
  throw Object.assign(new Error(`Claude did not confirm the peer message: ${result?.reason ?? 'no outcome'}. It may still run; it is not sent again.`), {code: 'PEER_UNCONFIRMED', nativeDelivery: result ?? null});
}
// A workspace given by path must be an existing absolute directory; nothing is created on a bad path.
export function existingDirectory(cwd) {
  let ok = false; try { ok = path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory(); } catch {}
  if (!ok) throw Object.assign(new Error(`cwd must be an existing absolute directory: ${cwd}; no session was created`), { status: 400, code: 'CWD_NOT_FOUND', dispatchNotStarted: true });
  return path.resolve(cwd);
}

export class ClaudeTools {
  history = new ClaudeHistory();
  archivedSnapshots = new WeakMap();
  provider = 'claude';
  transport = 'claude-desktop-native-main-renderer-rpc';
  callerThread = 'claude-desktop-native-controller';
  constructor(connectionFile) {
    this.native = new ClaudeNative(connectionFile); this.questions = new Map();
    // Chats whose closing question was answered here: it stays in the session until the next turn starts.
    this.closed = new Map();
  }
  async waitingSession(threadId) {
    const session = await this.native.request('getSession', [threadId]);
    if (!session) throw Object.assign(new Error('Claude session not found'), {status: 404, code: 'THREAD_NOT_FOUND', dispatchNotStarted: true});
    return session;
  }
  // The question a finished turn ends on. Its answer is an ordinary message in the chat.
  async closing(session) {
    if (session.isRunning || session.turnRunning) return null;
    const box = session.answerBox && typeof session.answerBox === 'object' ? session.answerBox : null, summary = session.postTurnSummary;
    const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
    let question = text(box?.ask);
    const labels = question && Array.isArray(box.actions) ? [...new Set(box.actions.map(action => text(action?.label)).filter(Boolean))] : [];
    if (!question && ['blocked', 'need_input'].includes(summary?.status_category)) question = text(summary.needs_action) ?? text(summary.status_detail);
    if (!question && summary?.status_category === 'review_ready')
      question = closingQuestion((await this.native.request('getTranscriptTail', [session.sessionId, 30]))?.messages, true);
    if (!question) return null;
    const current = { type: 'closing', chat: session.sessionId, turn: box?.afterUuid ?? summary?.summarizes_uuid ?? session.lastActivityAt ?? null, question, labels };
    const sent = this.closed.get(session.sessionId);
    if (sent?.digest === answerLib.digest(current)) return sent.unconfirmed ? { sent: true, current, questions: [] } : null;
    return { current, questions: [{ id: 'q1', header: null, question, multiSelect: false, allowText: true, options: labels.map(label => ({ label, description: null })) }] };
  }
  async readWaiting(threadId) {
    const session = await this.waitingSession(threadId), requests = answers.pending(session).map(answers.describe);
    for (const key of CLAUDE_PENDING_PROMPTS) if (session[key])
      requests.push(answerLib.describe({ requestId: key, current: { key }, kind: 'approval', title: key.replace(/^pending/, '').replace(/Prompt$/, ''), unsupported: 'app_dialog' }));
    if (!requests.length) {
      const closing = await this.closing(session);
      if (closing) requests.push(answerLib.describe({ requestId: 'closing', current: closing.current, kind: 'input', questions: closing.questions,
        ...(closing.sent ? { title: closing.current.question, unsupported: 'sent_unconfirmed' } : {}) }));
    }
    return { requests };
  }
  async answerWaiting(threadId, input) {
    if (input.requestId !== 'closing') return answerLib.submitted(this.native.request('answer', [{ ...input, threadId }]));
    const session = await this.waitingSession(threadId), closing = answers.pending(session).length ? null : await this.closing(session);
    answerLib.checkSeen(closing?.sent ? undefined : closing?.current, input.digest);
    const [row] = answerLib.checkAnswers(closing.questions, input.answer);
    // Marked first: a second click must not become a second message.
    this.closed.set(threadId, { digest: input.digest });
    try { await answerLib.submitted(this.native.request('sendMessage', [threadId, row.text || row.selected[0]])); }
    catch (error) { if (answerLib.refused(error)) this.closed.delete(threadId); else this.closed.set(threadId, { digest: input.digest, unconfirmed: true }); throw error; }
    return { status: 'answered' };
  }
  // The closing question of idle review_ready chats, read from their last turn; cached per turn.
  async closingQuestions(sessions) {
    const wanted = sessions.filter(x => !x.turnRunning && !x.isRunning && !claudeAwaiting(x) && x.postTurnSummary?.status_category === 'review_ready');
    const found = new Map();
    let lookups = 0;
    for (const session of wanted) {
      const turn = session.postTurnSummary.summarizes_uuid ?? String(session.lastActivityAt);
      const cached = this.questions.get(session.sessionId);
      if (cached?.turn === turn) { if (cached.question) found.set(session.sessionId, cached.question); continue; }
      if (lookups++ >= QUESTION_LOOKUPS) continue;
      try {
        const question = closingQuestion((await this.native.request('getTranscriptTail', [session.sessionId, 30]))?.messages);
        this.questions.set(session.sessionId, { turn, question });
        if (question) found.set(session.sessionId, question);
      } catch {}
    }
    for (const id of this.questions.keys()) if (!sessions.some(x => x.sessionId === id)) this.questions.delete(id);
    return found;
  }
  async preflightDispatch(){await withCapability('claude','send',async()=>{});}
  // Peer inputs from the router. A build validated for peerSend gets Claude's native
  // cross-session card; without it (or before any delivery began) the user-input path stays.
  async sendNotification(args){
    const peer=peerDelivery(args);
    if(peer){
      let result;
      try{result=await this.native.request('peerSend',[peer]);}
      catch(error){
        // A relay older than peerSend rejects the method before queueing it.
        const olderRelay=error.status===400&&/^Unsupported native API method/.test(error.message??'');
        if(!olderRelay&&!(error.dispatchNotStarted&&['CAPABILITY_UNSUPPORTED','CONTRACT_MISMATCH'].includes(error.code)))throw error;
      }
      if(result!==undefined)return peerOutcome(result);
    }
    return this.call('send_message_to_thread',args);
  }
  async readThread(args,watch=false) {
    const {threadId,turnLimit=10}=args;
    const session=await this.native.request('getSession',[threadId]);
    if(!session||session.sessionId!==threadId)throw Object.assign(new Error('Claude session not found'),{status:404,code:'THREAD_NOT_FOUND',dispatchNotStarted:true,dispatchStage:'notStarted'});
    const active=!!(session.turnRunning||session.isRunning);
    const short=watch && session.isArchived===true && !active && session.sessionId===threadId;
    const parts=[];
    let hasMore=false,count=0;
    for await (const page of this.history.pages(this.native,threadId,{tail:true,short})) {
      parts.push(page.rows);
      count+=page.rows.filter(row=>row.type==='user').length;
      hasMore=page.more;
      if(count>=turnLimit)break;
    }
    const rows=parts.reverse().flat();
    const turns=claudeTurns(rows,session).reverse();
    const snapshot={thread:{id:session.sessionId,kind:'claude',hostId:'local',title:session.title,cwd:session.cwd,
      archived:session.isArchived===true,status:{type:active?'active':'idle'}},
      turns:turns.slice(0,turnLimit),hasMore:hasMore||turns.length>turnLimit};
    if(short&&!turns.length && rows.at(-1)?.message?.stop_reason==='end_turn')
      this.archivedSnapshots.set(snapshot,{session,anchor:rows.at(-1)});
    return snapshot;
  }
  // Read-only: is a bridge message with one of these IDs already in the chat? Used after a
  // send whose answer never came. Only true proves anything; false leaves the outcome unknown.
  async findDeliveredInput({threadId,messageIds,since}) {
    const from=since-60000;
    for await(const page of this.history.pages(this.native,threadId,{keep:deliveryMark})) {
      if(page.rows.some(row=>row.ids.some(id=>messageIds.includes(id))))return true;
      // Newest page first: every later page is older still.
      if(page.rows.some(row=>Date.parse(row.timestamp)<from))return false;
    }
    return false;
  }
  async readWatch(args) { return this.readThread(args,true); }
  async readTrackedTurn(threadId,turnId,snapshot) {
    const archived=this.archivedSnapshots.get(snapshot);
    if(archived?.session.sessionId===threadId) {
      const {session,anchor}=archived;
      const turn=await archivedTurn(session,turnId,anchor);
      if(turn) {
        const current=await this.native.request('getSession',[threadId]);
        if(current?.sessionId===threadId&&current.cliSessionId===session.cliSessionId&&current.isArchived&&
           !current.turnRunning&&!current.isRunning&&current.lastActivityAt===session.lastActivityAt)return turn;
        return null;
      }
    }
    // Retain the next real user as a boundary, discarding all newer turns.
    // Evaluate the target only when its original user UUID has been reached.
    const suffix=[];
    for await(const page of this.history.pages(this.native,threadId)) {
      for(let i=page.rows.length-1;i>=0;i--){
        const row=page.rows[i];
        if(row.type==='user'&&row.uuid===turnId){
          const session=await this.native.request('getSession',[threadId]);
          if(!session||(session.sessionId&&session.sessionId!==threadId))return null;
          return claudeTurns([row,...suffix.reverse()],session).find(turn=>turn.id===turnId)??null;
        }
        if(row.type==='user')suffix.length=0;
        suffix.push(row);
      }
    }
    return null;
  }
  async readSettings(threadId) {
    const session = await this.native.request('getSession', [threadId]);
    if (!session) throw Object.assign(new Error('Claude session not found'), {status: 404, code: 'THREAD_NOT_FOUND', dispatchNotStarted: true, dispatchStage: 'notStarted'});
    return { settings: { model: session.model, reasoningEffort: session.effort ?? null, cwd: session.cwd, environmentId: session.startedFromEnvironmentId ?? null, permissionMode: session.permissionMode, cliVersion: session.processCliVersion ?? null } };
  }
  // Archives only an idle chat, and confirms it. The turn that just ended may still be
  // settling when a task completes, so wait for it briefly.
  async archiveThread(threadId, archived = true, _hostId, { waitMs = 500, attempts = 20 } = {}) {
    let session;
    for (let attempt = 0; ; attempt++) {
      session = await this.native.request('getSession', [threadId]);
      if (!session) throw Object.assign(new Error('Claude session not found'), {status: 404, code: 'THREAD_NOT_FOUND'});
      if ((session.isArchived === true) === archived) return;
      if (!archived || !(session.isRunning || session.turnRunning)) break;
      if (attempt >= attempts) throw Object.assign(new Error('Claude chat is still running; it was not archived'), {status: 409, code: 'THREAD_BUSY'});
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
    await this.native.request(archived ? 'archive' : 'unarchive', [threadId]);
    const after = await this.native.request('getSession', [threadId]);
    if ((after?.isArchived === true) !== archived) throw new Error('Claude did not confirm the archive change');
  }
  // A Claude Code session starts in any directory: a cwd is used as the session's folder,
  // which is what loads that project's CLAUDE.md, skills, memory and permissions.
  async prepareExecution(execution, { threadId } = {}) {
    if (threadId || !execution.cwd) return execution;
    if (execution.target.type === 'project') throw Object.assign(new Error('Give a Claude chat either cwd or projectId, not both'), { status: 400 });
    execution.cwd = existingDirectory(execution.cwd);
    return execution;
  }
  async call(tool, args) {
    switch (tool) {
      case 'list_projects': {
        const detected = await this.native.request('getDetectedProjects');
        const listed = await this.native.request('getSessionList');
        const byPath = new Map();
        for (const row of [...listed.sessions.map(x => ({ path: x.originCwd ?? x.cwd, name: path.basename(x.originCwd ?? x.cwd) })), ...detected]) {
          if (!row.path) continue;
          const key = path.resolve(row.path).toLowerCase();
          if (!byPath.has(key)) byPath.set(key, { projectId: key, projectKind: 'local', label: row.name, path: row.path, hostId: 'local' });
        }
        return { projects: [...byPath.values()] };
      }
      case 'list_threads': {
        const result = await this.native.request('getSessionList');
        const listed = result.sessions.filter(x => !x.isArchived).sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, args.limit ?? 50);
        const questions = await this.closingQuestions(listed);
        const awaiting = x => claudeAwaiting(x) ?? (questions.has(x.sessionId) ? { kind: 'input', question: questions.get(x.sessionId) } : null);
        return { defaultKind: 'claude', pinnedThreads: [], threads: listed.map(x => ({ id: x.sessionId, kind: 'claude', hostId: 'local', projectId: path.resolve(x.originCwd ?? x.cwd).toLowerCase(), cwd: x.cwd, title: x.title, status: x.turnRunning || x.isRunning ? 'active' : 'idle', model: x.model, effort: x.effort ?? null, updatedAt: x.lastActivityAt, ...(awaiting(x) ? { awaiting: awaiting(x) } : {}),
          // The server id of a chat that has one: Claude's own links find the local chat from it.
          ...(serverSession(x) ? { linkId: serverSession(x) } : {}) })) };
      }
      case 'read_thread': return this.readThread(args);
      case 'create_thread': {
        let cwd;
        if (args.cwd) cwd = existingDirectory(args.cwd);
        else if (args.target.type === 'project') {
          const { projects } = await this.call('list_projects', {});
          cwd = projects.find(project => project.projectId === args.target.projectId)?.path;
          if (!cwd) throw new Error('Unknown Claude projectId; query /v1/projects');
        } else {
          cwd = fileURLToPath(projectURL("runtime/claude-workspace/"));
          fs.mkdirSync(cwd, { recursive: true });
        }
        // The native renderer contract requires model, even though the SDK itself has a default.
        const listed = await this.native.request('getSessionList');
        const model = args.model ?? listed.sessions.find(x => !x.isArchived && x.model)?.model;
        if (!model) throw new Error('No observed desktop model; provide model explicitly');
        const result = await this.native.request('start', [{ cwd, model, message: args.prompt, title: args.title ?? 'Bridge task', useWorktree: false, ...args.thinking ? { effort: args.thinking } : {} }]);
        return { threadId: result.sessionId, hostId: 'local' };
      }
      case 'send_message_to_thread': {
        if (args.model) await this.native.request('setModel', [args.threadId, args.model]);
        if (args.thinking) {
          await this.native.request('setEffort', [args.threadId, args.thinking]);
          const accepted = await this.native.request('getSession', [args.threadId]);
          if (accepted.effort !== args.thinking) throw new Error(`Claude did not accept effort ${args.thinking}; read back ${accepted.effort}`);
        }
        try {
          await this.native.request('sendMessage', [args.threadId, args.prompt]);
        } catch (error) {
          if (/Claude session not found/i.test(error.message ?? '')) {
            throw Object.assign(error, {status: 404, code: 'THREAD_NOT_FOUND', dispatchNotStarted: true, dispatchStage: 'notStarted'});
          }
          throw error;
        }
        return { threadId: args.threadId };
      }
      default: throw new Error(`Claude adapter does not implement ${tool}`);
    }
  }
  close() {}
}
