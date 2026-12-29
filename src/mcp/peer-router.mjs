import {projectURL,sourcePath} from "../lib/paths.mjs";
import fs from 'node:fs';
import { geminiService } from '../adapters/gemini/gemini-service.mjs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {execFile} from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../core/contracts.mjs';
import { writeJson, writeStartupJson } from '../lib/json-storage.mjs';
import { RouterStateStore } from './router-state-store.mjs';
import { readRouterSnapshot } from './router-persistence.mjs';
import { WaitingAnswers } from './waiting-answers.mjs';
import {publicResult,bridgeHeader,errorData} from '../core/collaboration.mjs';
import {coordinator} from '../compat/compatibility.mjs';
import {canaryReceipt} from '../compat/canary-receipts.mjs';
import {delegationFile, delegationNotice, ownerDelegation, verifiedPeer} from './delegations.mjs';
import {HealthMonitor} from './health-monitor.mjs';
import healthSnapshot from '../core/health-snapshot.cjs';
import {CallbackForwarder} from './callback-forwarder.mjs';
import {SCRIPT_ROUTE,scriptCreateTask} from './script-callers.mjs';
import {skillGuide,skillLookup} from './bridge-skill.mjs';
import {RemotePeers} from './remote-peers.mjs';
import {openApps} from './open-apps.mjs';

// Several plain messages or replies from one chat to another within a few seconds reach the
// recipient as one native input, so it wakes once (see docs/peer-delivery.md). The first of a
// burst goes out at once; later ones wait until the sender has been quiet for quietMs, or at
// most maxHoldMs. Each message keeps its own ID, receipts and acknowledgement. coalesce: null turns it off.
export const COALESCE_POLICY = Object.freeze({ quietMs: 4000, maxHoldMs: 15000, maxMessages: 20 });
const coalescable = (message, job) => job?.status === 'queued' && !job.needsLookup && !job.relay && !job.batchLead &&
  ['message', 'reply'].includes(message?.kind) && message.expectReply !== true && !message.delegationGrant &&
  !message.remoteHostId && !message.decisionId && !message.recipientUnchecked;
const pairKey = message => `${message.from.node ?? ''}|${message.from.app}:${message.from.threadId}>${message.to.app}:${message.to.threadId}`;

const ROOT = fileURLToPath(projectURL(''));
const bad = (status, message) => Object.assign(new Error(message), { status });
const notStartedBad = (status, code, message) => Object.assign(bad(status, message), { code, dispatchNotStarted: true, dispatchStage: 'notStarted' });
// The bridge connects different harnesses. Same-app chats use the harness's own
// session messaging (Claude SendMessage/start_session, Codex's own channel).
// Replies and decision answers to existing items are still allowed to finish.
const sameAppHint = app => app === 'antigravity'
  ? 'use native send_message for same-project/subagents, ConversationService + "$ANTIGRAVITY_AGENTAPI_EXE agentapi send-message <id> -- <msg>" for cross-project local chats, or agy-lan-bridge for remote LAN peers'
  : `use ${app}'s own session messaging instead`;
export function crossApp(from, to) {
  if (from?.app && to?.app && from.app === to.app)
    throw Object.assign(bad(400, `Same-app bridge traffic is rejected (${from.app} to ${to.app}); ${sameAppHint(from.app)}`), { code: 'SAME_APP_FORBIDDEN', dispatchNotStarted: true, dispatchStage: 'notStarted' });
}
export const isDeliverableRemoteHost = (app, hostId) =>
  app === 'codex' && typeof hostId === 'string' && /^(?:remote-control|ssh|wsl):/.test(hostId);
const text = (value, field) => { if (typeof value !== 'string' || !value.trim()) throw bad(400, `${field} is required`); return value; };
const address = value => {
  if (!value || !['codex', 'claude', 'deepseek', 'antigravity'].includes(value.app)) throw bad(400, 'Address requires app=codex|claude|deepseek|antigravity');
  text(value.threadId, 'threadId');
  const prefixed = /^(codex|claude|deepseek|antigravity):(.*)$/i.exec(value.threadId.trim());
  if (prefixed) {
    const [, prefixApp, bare] = prefixed;
    const hint = bare.trim() && prefixApp.toLowerCase() === value.app
      ? `; pass bare threadId="${bare.trim()}" with app="${value.app}"`
      : ` (target app is "${value.app}")`;
    throw notStartedBad(400, 'INVALID_THREAD_ID', `threadId "${value.threadId}" must not include the "${prefixApp}:" app prefix${hint}; nothing was queued`);
  }
  if (value.node !== undefined && value.node !== null && !/^n_[a-z2-7]{26}$/.test(value.node)) throw notStartedBad(400, 'INVALID_NODE', `node "${value.node}" must be a roster node id; resolve names first`);
  return value.node ? { node: value.node, app: value.app, threadId: value.threadId } : { app: value.app, threadId: value.threadId };
};
// Addresses on other machines carry their node id; local ones never do.
const equal = (a, b) => a.app === b.app && a.threadId === b.threadId && (a.node ?? null) === (b.node ?? null);
const atomic = (file, value) => writeJson(file, value);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
// An idempotency key whose message was deleted keeps only a fingerprint hash, so the
// same messageId can never be accepted again as a new message (no replay after delete).
export function idempotentMessage(state, key, fingerprint, conflict) {
  const existing = state.keys[key];
  if (!existing) return undefined;
  const same = existing.fingerprint !== undefined ? existing.fingerprint === fingerprint : existing.fingerprintSha256 === sha256(fingerprint);
  if (!same) throw bad(409, conflict);
  if (existing.deletedAt) throw Object.assign(bad(410, 'This messageId was already sent; its record was deleted by the owner and it will not be sent again'), { code: 'MESSAGE_DELETED', dispatchNotStarted: true, dispatchStage: 'notStarted' });
  return state.messages[existing.id];
}
// Only finished messages may be deleted. Unknown native outcomes, queued or in-flight
// work, and messages a pending decision still points at always stay.
const DELETABLE_JOB = new Set(['completed', 'failed', 'interrupted', 'expired']);
// What the owner can conclude about a message that needs a check, after looking at the target chat.
const REVIEW_OUTCOMES = new Set(['confirmed_delivered', 'confirmed_not_delivered', 'ignored']);
const REVIEWABLE_STAGES = new Set(['unknown', 'failed', 'interrupted']);
// A decision closed by its recipient: with an option, or by declining them all.
const isAnswered = decision => ['answered', 'declined'].includes(decision?.status);
const DECLINED = '所有选项都不选';
const DELETABLE_MESSAGE = new Set(['completed', 'replied', 'consumed', 'failed', 'interrupted', 'expired']);

export class PeerRouter {
  constructor({ directory = sourcePath(ROOT, 'runtime/router'), backendRequest, pollMs = 1000, healthOptions = {}, delegationPath = delegationFile, skillState = skillLookup({home: process.env.DESKTOP_BRIDGE_SKILL_HOME || undefined}), archiveDirectory, relayDirectory, storeOptions = {}, coalesce = COALESCE_POLICY } = {}) {
    this.delegationPath = delegationPath; this.skillState = skillState;
    this.directory = directory; fs.mkdirSync(directory, { recursive: true });
    // <root>/runtime/router -> <root>/archive, next to the protocol-file archives.
    this.archiveDirectory = archiveDirectory ?? path.resolve(directory, '..', '..', 'archive');
    this.stateFile = path.join(directory, 'state.json');
    const recovered = readRouterSnapshot(this.stateFile, {allowNew:true});
    this.state = recovered ? recovered.state : { version: 1, token: crypto.randomBytes(32).toString('hex'), messages: {}, jobs: {}, decisions: {}, keys: {} };
    for (const [key, entry] of Object.entries(this.state.keys)) {
      const message = this.state.messages[entry.id];
      if (!message || message.callerId) continue;
      const prefix = `${message.from.app}:${message.from.threadId}:`;
      if (key.startsWith(prefix)) message.callerId = key.slice(prefix.length);
    }
    this.backendRequest = backendRequest ?? this.nativeRequest.bind(this);
    this.busy = new Set(); this.replyLocks=new Map();this.openReplyGroups=new Set();this.state.health??={};this.state.healthSubscribers??={};
    this.reconcileAt = new Map();
    this.coalesce = coalesce; this.lastPairDispatch = new Map(); this.pendingBatches = new Map();
    this.healthLogAt=new Map();
    this.callbackForwarder=new CallbackForwarder(this);
    this.remote=new RemotePeers(this,{relayDirectory});
    this.answers=new WaitingAnswers({router:this,remote:this.remote,directory:path.join(directory,'..','approvals')});
    this.healthMonitor=new HealthMonitor({...healthOptions,initial:this.state.health,request:(...args)=>this.backendRequest(...args),onResult:(row,transition)=>this.recordHealth(row,transition)});
    this.requeueRefused();
    this.store = new RouterStateStore({file:this.stateFile, state:this.state, incremental:'auto', ...storeOptions, previousBase:recovered?.previousBase});
    this.store.coolDown(); this.coolTimer = setInterval(() => this.store.coolDown(), 600000); this.coolTimer.unref();
    this.timer = setInterval(() => void this.tick(), pollMs); this.timer.unref(); this.save();
  }
  // Backends used to answer the retry of a delivery they had refused unsent with that
  // stored failure, which ended it. blockedByUpdate marks the refusal; the backend
  // still checks the durable key, so a delivery that did happen is not repeated.
  requeueRefused(now = Date.now()) {
    const open = message => message?.status === 'failed' && !message.review && !message.archivedAt && !message.deletedAt && !message.deliveredAt && !message.replyMessageId;
    const requeue = (id, status) => { this.state.jobs[id] = { ...this.state.jobs[id], status, error: undefined }; this.state.messages[id] = { ...this.state.messages[id], status: 'queued' }; };
    for (const [id, job] of Object.entries(this.state.jobs)) {
      if (job.status !== 'failed' || !job.blockedByUpdate || job.batchLead || job.relay || !/^Stored failed result for task /.test(job.error ?? '')) continue;
      const batch = job.batch ?? [id];
      if (now > this.state.messages[id]?.expiresAt || !batch.every(member => this.state.jobs[member]?.status === 'failed' && open(this.state.messages[member]))) continue;
      // Followers of a batch wait as 'dispatching' and take over the lead's outcome (syncBatch).
      for (const member of batch) requeue(member, member === id ? 'queued' : 'dispatching');
    }
  }
  // Marks the state for writing and returns a promise that resolves true once this
  // change is on disk (false when that write failed; it is retried and the state
  // stays in memory). Writes never block the event loop and a burst costs one write.
  // Await it only where an action must not run before its record survives a crash.
  save() { return this.store.save(); }
  get saveFailure() { return this.store.failure; }
  // A finished message may be frozen (see router-state-store.mjs); take a mutable copy first.
  mutable(id) { return this.store.thaw(id); }
  async nativeRequest(app, route, method = 'GET', body, key, options = {}) {
    const file = sourcePath(ROOT, { codex: 'runtime/connection.json', claude: 'runtime/claude/connection.json', deepseek: 'runtime/deepseek/connection.json', antigravity: 'runtime/antigravity/connection.json' }[app] ?? 'invalid-app');
    const unavailable = () => {
      const adapter = ['codex','claude'].includes(app) ? coordinator.state().apps[app] : null;
      const code = adapter?.blockedReason ?? 'SERVICE_INITIALIZING';
      return Object.assign(bad(503, adapter?.lastError ?? 'Desktop service is unavailable'), {
        code, dispatchNotStarted:true, dispatchStage:'notStarted'
      });
    };
    let connection;
    try { connection = JSON.parse(fs.readFileSync(file)); }
    catch (error) { if (error.code === 'ENOENT') throw unavailable(); throw error; }
    if (connection.initializing || typeof connection.baseUrl !== 'string') throw unavailable();
    let response;
    try {
      response = await fetch(connection.baseUrl + route, { method, headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 65000) });
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') throw unavailable();
      throw error;
    }
    const result = await response.json(); if (!response.ok) throw Object.assign(bad(response.status,typeof result.error==='string'?result.error:JSON.stringify(result)),{code:result.code,dispatchNotStarted:result.dispatchNotStarted,dispatchStage:result.dispatchStage}); return result;
  }
  // The folder the creating chat works in, so a chat it creates loads the same project's
  // skills, memory and permissions. The bridge's own scratch folders under runtime/ are not workspaces.
  async creatorWorkspace(who) {
    let settings;
    try { settings = await this.backendRequest(who.app, `/v1/threads/${encodeURIComponent(who.threadId)}/settings`); } catch { return null; }
    const cwd = settings?.settings?.cwd ?? settings?.cwd;
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
    const scratch = path.resolve(this.directory, '..');
    const inside = path.relative(scratch, path.resolve(cwd));
    if (!inside || (!inside.startsWith('..') && !path.isAbsolute(inside))) return null;
    return path.resolve(cwd);
  }
  async validate(who) { address(who);try{await this.backendRequest(who.app, `/v1/threads/${encodeURIComponent(who.threadId)}/settings`);}catch{await this.backendRequest(who.app,`/v1/threads/${encodeURIComponent(who.threadId)}`);} }
  async validateRecipient(who, { kind = 'message' } = {}) {
    address(who);
    let snapshot;
    try {
      snapshot = await this.backendRequest(who.app, `/v1/threads/${encodeURIComponent(who.threadId)}`);
    } catch (error) {
      const message = error.message ?? String(error);
      if (/is not materialized yet; thread\/turns\/list is unavailable before first user message/i.test(message)) return { hostId: 'local', remoteControl: false };
      if (error.status === 404 || ['THREAD_NOT_FOUND', 'RECIPIENT_NOT_DELIVERABLE'].includes(error.code) ||
          /No Codex thread found for threadId:|Claude session not found|\bsession\b.*not found|Antigravity conversation .* not found|Antigravity conversation IDs are UUIDs/i.test(message)) {
        throw notStartedBad(error.status === 400 ? 400 : 404, 'RECIPIENT_NOT_DELIVERABLE',
          `Recipient thread "${who.threadId}" on ${who.app} does not exist or is not deliverable (${message}); nothing was queued. Verify threadId with bridge_list_threads or use an authorized creation path.`);
      }
      if (error.status === 503) return { hostId: 'local', remoteControl: false };
      throw Object.assign(bad(error.status ?? 502, message), {
        code: error.code ?? 'NATIVE_UNAVAILABLE',
        dispatchNotStarted: true,
        dispatchStage: 'notStarted',
      });
    }
    const thread = snapshot?.thread;
    if (who.app === 'codex' && thread?.kind && thread.kind !== 'codex') {
      throw notStartedBad(400, 'RECIPIENT_NOT_DELIVERABLE',
        `Codex thread "${who.threadId}" has kind="${thread.kind}" and cannot receive desktop bridge messages; nothing was queued. Use a local desktop Codex thread (kind="codex", hostId="local").`);
    }
    if (thread?.hostId && thread.hostId !== 'local') {
      if (kind === 'message' && isDeliverableRemoteHost(who.app, thread.hostId)) {
        return { hostId: thread.hostId, remoteControl: true };
      }
      if (kind === 'decision_request' && isDeliverableRemoteHost(who.app, thread.hostId)) {
        throw notStartedBad(400, 'REMOTE_DECISION_UNSUPPORTED',
          `Recipient thread "${who.threadId}" on ${who.app} runs on remote host "${thread.hostId}" and cannot invoke local bridge_answer_decision; nothing was queued. Use bridge_send(expectReply=true) instead.`);
      }
      throw notStartedBad(400, 'REMOTE_THREAD_READ_ONLY',
        `Recipient thread "${who.threadId}" on ${who.app} belongs to non-local host "${thread.hostId}" and is read-only through this machine's desktop bridge; nothing was queued. Target a local thread (hostId="local") or a connected Codex remote-control:/ssh:/wsl: session via bridge_send.`);
    }
    return { hostId: thread?.hostId ?? 'local', remoteControl: false };
  }
  async currentTurn(who){
    try{const snapshot=await this.backendRequest(who.app,`/v1/threads/${encodeURIComponent(who.threadId)}`),latest=snapshot.turns?.[0];return snapshot.thread?.status?.type==='active'&&latest?.status==='inProgress'?latest.id:null;}catch{return null;}
  }
  receipt(who,turnId,onlyId){
    const incoming=Object.values(this.state.messages).filter(item=>equal(item.to,who));
    const unconfirmed=incoming.filter(item=>item.deliveredAt&&!item.consumption?.acknowledgedAt&&!item.archivedAt);
    const legacy=item=>item.protocolVersion!==2&&!item.consumption;
    return {consumedMessageIds:incoming.filter(item=>item.consumption?.status==='acknowledged'&&(turnId?item.consumption.turnId===turnId:item.id===onlyId)).map(item=>item.id),turnId:turnId??null,queuedCount:incoming.filter(item=>['queued','dispatching'].includes(this.state.jobs[item.id]?.status)).length,unconfirmedDeliveredCount:unconfirmed.filter(item=>!legacy(item)&&item.expectReply&&!['completed','replied','failed','interrupted','expired'].includes(item.status)).length,legacyUnconfirmedCount:unconfirmed.filter(legacy).length,archivedCount:incoming.filter(item=>item.archivedAt).length};
  }
  async acknowledge(input){
    if(Array.isArray(input.messageIds)){
      if(!input.messageIds.length||input.messageIds.length>50)throw bad(400,'messageIds must list 1 to 50 messages');
      const results=[];for(const messageId of input.messageIds){try{results.push(await this.acknowledge({...input,messageIds:undefined,messageId}));}catch(error){results.push({messageId,error:error.message,code:error.code??null,status:error.status??null});}}
      return {acknowledged:results.filter(r=>!r.error).length,results};
    }
    let message=this.state.messages[text(input.messageId,'messageId')];if(!message)throw bad(404,'Message not found');
    if(!equal(address(input.from),message.to))throw bad(403,'Only the recipient can acknowledge this message');
    if(!message.consumption?.acknowledgedAt){
      const turnId=await this.currentTurn(message.to);
      message=this.mutable(message.id);if(!message)throw bad(404,'Message not found');
      if(!message.consumption?.acknowledgedAt)message.consumption={status:'acknowledged',acknowledgedAt:new Date().toISOString(),turnId,evidence:'recipient-explicit-ack'};
      if(message.status==='delivered')message.status='consumed';this.save();
      const job=this.state.jobs[message.id];if(job?.status==='awaiting_ack'&&turnId&&turnId===job.observedTurnId){job.status='delivered';this.save();void this.tick();}
    }
    return {messageId:message.id,consumption:message.consumption,receipt:this.receipt(message.to,message.consumption.turnId,message.id)};
  }
  async send(input, kind = 'message') {
    input = this.withNode(input);
    if (!input.to?.node) crossApp(input.from, input.to);
    const from = address(input.from), to = address(input.to);
    if (equal(from, to)) throw bad(400, 'Use a different recipient');
    text(input.text, 'text'); if (input.text.length > 65536) throw bad(400, 'Message exceeds 64 KiB');
    if(input.taskVersion!==undefined&&(typeof input.taskVersion!=='string'||!input.taskVersion.trim()||input.taskVersion.length>1024))throw bad(400,'taskVersion must be a nonempty string up to 1024 characters');
    const key = input.messageId ? `${from.app}:${from.threadId}:${input.messageId}` : null;
    const fingerprint = canonicalJson({ ...input, from, to, kind });
    if (key && this.state.keys[key]) return idempotentMessage(this.state, key, fingerprint, 'messageId reused with different content');
    if (to.node) await this.remote.validateOutbound(from, to);
    const recipientMeta = to.node ? null : await this.validateRecipient(to, { kind });
    const message = this.prepareMessage(input, kind, recipientMeta);
    this.commitQueue();
    return message;
  }

  // Resolves to.node (id or roster name); this machine's own node becomes a local address.
  withNode(input) {
    if (input?.from?.node) throw notStartedBad(400, 'BAD_SENDER', 'Only a local chat can send');
    if (input?.to?.node === undefined || input.to.node === null) return input;
    const node = this.remote.resolveNode(input.to.node);
    const to = { ...input.to }; if (node) to.node = node; else delete to.node;
    return { ...input, to };
  }
  commitQueue() {
    this.save();
    void this.tick();
  }

  prepareMessage(input, kind, recipientMeta = null) {
    const from = address(input.from), to = address(input.to);
    if (equal(from, to)) throw bad(400, 'Use a different recipient');
    text(input.text, 'text'); if (input.text.length > 65536) throw bad(400, 'Message exceeds 64 KiB');
    if(input.taskVersion!==undefined&&(typeof input.taskVersion!=='string'||!input.taskVersion.trim()||input.taskVersion.length>1024))throw bad(400,'taskVersion must be a nonempty string up to 1024 characters');
    const key = input.messageId ? `${from.app}:${from.threadId}:${input.messageId}` : null;
    const fingerprint = canonicalJson({ ...input, from, to, kind });
    if (key && this.state.keys[key]) return idempotentMessage(this.state, key, fingerprint, 'messageId reused with different content');
    const id = crypto.randomUUID();
    const sourceTurnId = input.sourceTurnId ?? null;
    const message = { id, callerId:input.messageId ?? null, explicitTtl:input.ttlMs!==undefined, kind, from, to, text: input.text, expectReply: kind === 'message' && input.expectReply !== false, replyTo: input.replyTo ?? null, decisionId: input.decisionId ?? null, status: 'queued', createdAt: new Date().toISOString(), expiresAt: Date.now() + (input.ttlMs ?? 3600000),taskVersion:input.taskVersion??null,sourceTurnId,receipt:input.receipt??null,consumption:{status:'unconfirmed',turnId:null},protocolVersion:2,...(recipientMeta?.remoteControl?{remoteHostId:recipientMeta.hostId,responseMode:'remote-turn'}:{}) };
    const verified = verifiedPeer(input.from);
    const grant = ownerDelegation(this.delegationPath, from, verified);
    if (grant) message.delegationGrant = grant;
    // Sent along to another machine, whose own delegation file may name this chat (§11.6).
    if (verified) message.senderVerified = true;
    this.enqueue(message);
    if (key) this.state.keys[key] = { id, fingerprint };
    // Only a send that could supersede an automatic reply needs native turn
    // evidence. Capture it asynchronously after the queue entry is durable.
    const originals = kind === 'message' ? Object.values(this.state.messages).filter(item =>
      item.expectReply && !item.replyMessageId && item.consumption?.turnId &&
      equal(item.to, from) && equal(item.from, to)) : [];
    if (originals.length) {
      for (const original of originals) (original.pendingTurnChecks ??= []).push(id);
      const capture = async () => {
        const turn = sourceTurnId ?? await this.currentTurn(from);
        if (!turn) return;
        message.sourceTurnId = turn;
        for (const original of originals) {
          original.pendingTurnChecks = original.pendingTurnChecks.filter(pending => pending !== id);
          if (original.consumption.turnId === turn) original.autoReplySuppressedBy = id;
          const job = this.state.jobs[original.id];
          if (!original.pendingTurnChecks.length && job.status === 'awaiting_ack' &&
              original.consumption.turnId === job.observedTurnId) job.status = 'delivered';
        }
        this.save();
      };
      void capture().catch(() => {});
    }
    return message;
  }

  enqueue(message) {
    this.state.messages[message.id] = message;
    this.state.jobs[message.id] = {id:message.id, status:'queued'};
    if (message.to.node) {
      try { this.remote.queueMessage(message); }
      catch (error) { delete this.state.messages[message.id]; delete this.state.jobs[message.id]; throw error; }
    }
  }

  outbox({from, after, stage, limit = 20}) {
    const who = address(from);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw bad(400, 'limit must be 1-50');
    const sent = Object.values(this.state.messages).filter(message => equal(message.from, who)).reverse();
    const cursor = after === undefined ? -1 : sent.findIndex(message => message.id === after);
    if (after !== undefined && cursor === -1) throw bad(400, 'Unknown outbox cursor');
    const receipts = [];
    for (const message of sent.slice(cursor + 1)) {
      const receipt = this.delivery(message);
      if (!stage || stage === receipt.stage) receipts.push(receipt);
      if (receipts.length > limit) break;
    }
    const hasMore = receipts.length > limit;
    if (hasMore) receipts.pop();
    return {receipts, nextCursor:hasMore ? receipts.at(-1).id : null};
  }

  delivery(message) {
    const job = this.state.jobs[message.id];
    const stage = message.replyMessageId ? 'replied' : message.consumption?.acknowledgedAt ? 'acknowledged'
      : ['unknown','failed','expired','interrupted'].includes(job.status) ? job.status
      : message.deliveredAt ? 'delivered' : job.status === 'queued' && job.blockedByUpdate
        ? job.blockedByUpdate === 'CONTRACT_MISMATCH' ? 'waiting_for_contract'
          : ['SERVICE_INITIALIZING','CREDENTIALS_NOT_READY','APP_NOT_RUNNING','APP_WINDOW_UNAVAILABLE'].includes(job.blockedByUpdate) ? 'waiting_for_connection' : 'waiting_for_adapter'
        : job.status;
    return {id:message.id, callerId:message.callerId ?? null, kind:message.kind, from:message.from, to:message.to,
      stage, jobStatus:job.status, createdAt:message.createdAt, deliveredAt:message.deliveredAt ?? null,
      acknowledgedAt:message.consumption?.acknowledgedAt ?? null, replyId:message.replyMessageId ?? null,
      reason:job.error ?? job.lastError ?? job.blockedByUpdate ?? job.skippedReason ?? null,
      ...(this.ownerReviewed(message)&&message.review.stage===stage?{review:{outcome:message.review.outcome,note:message.review.note,reviewedAt:message.review.reviewedAt}}:{}),
      ...(message.archivedAt?{archivedAt:message.archivedAt}:{}),
      ...(job.faultSince?{faultSince:job.faultSince,faultCount:job.faultCount,faultCode:job.lastErrorCode??null}:{})};
  }
  async reply(input) {
    // One text answering several requests: one reply per request. The replies share a group that is
    // held until all of them exist and then goes out as one input per recipient chat, so the text is
    // never delivered twice because the first reply left while the next was still being made.
    if(Array.isArray(input.messageIds)){
      if(!input.messageIds.length||input.messageIds.length>50)throw bad(400,'messageIds must list 1 to 50 messages');
      const replyGroup=crypto.randomUUID();this.openReplyGroups.add(replyGroup);
      const results=[];
      try{for(const messageId of input.messageIds){try{const reply=await this.reply({...input,messageIds:undefined,messageId,replyGroup});results.push({messageId,replyId:reply.id,status:reply.status});}catch(error){results.push({messageId,error:error.message,code:error.code??null,status:error.status??null});}}}
      finally{this.openReplyGroups.delete(replyGroup);void this.tick();}
      return {replied:results.filter(r=>!r.error).length,results};
    }
    const key=text(input.messageId,'messageId'),previous=this.replyLocks.get(key)??Promise.resolve();
    const operation=previous.catch(()=>{}).then(()=>this.replyOnce(input));this.replyLocks.set(key,operation);
    try{return await operation;}finally{if(this.replyLocks.get(key)===operation)this.replyLocks.delete(key);}
  }
  async replyOnce(input) {
    let original = this.state.messages[text(input.messageId, 'messageId')];
    if (!original) throw bad(404, 'Message not found');
    const sender = address(input.from);
    if (!equal(sender, original.to)) throw bad(403, 'Only the recipient can reply');
    if(!original.expectReply)throw bad(409,'This message has expectReply=false; acknowledge if needed, do not reply');
    text(input.text, 'text');
    if (original.replyMessageId) {
      const reply = this.state.messages[original.replyMessageId];
      if (reply.text !== input.text&&!input.automatic) throw bad(409, 'This message already has a different final reply'); return reply;
    }
    if (!input.automatic && !original.from.node) await this.validateRecipient(original.from, { kind: 'reply' });
    original = this.mutable(original.id); if (!original) throw bad(404, 'Message not found');
    if (!input.automatic) {
      original.responseMode = 'explicit';
      if (!original.consumption?.acknowledgedAt) {
        original.consumption = {status:'acknowledged', acknowledgedAt:new Date().toISOString(),
          turnId:null, evidence:'recipient-explicit-reply'};
      }
    }
    const receipt=this.receipt(sender,original.consumption?.turnId,original.id);receipt.requestMessageId=original.id;receipt.requestConsumedTurnId=original.consumption?.turnId??null;
    const reply = this.prepareMessage({ from: input.automatic ? sender : input.from, to: original.from, text: input.text, replyTo: original.id, messageId: `reply:${original.id}`, expectReply: false,...original.taskVersion?{taskVersion:original.taskVersion}:{},...original.from.node?{}:{receipt} }, 'reply');
    if (input.replyGroup && !original.from.node && reply.replyTo === original.id && this.state.jobs[reply.id]?.status === 'queued') { const live = this.mutable(reply.id); if (live) live.replyGroup = input.replyGroup; }
    original.responseMode??='automatic';
    original.replyMessageId = reply.id; original.status = 'replied'; this.commitQueue(); return reply;
  }
  async requestDecision(input) {
    text(input.question, 'question');
    if (!Array.isArray(input.options) || input.options.length < 2 || input.options.length > 10 || input.options.some(x => typeof x !== 'string' || !x.trim()) || new Set(input.options).size !== input.options.length) throw bad(400, 'Provide 2-10 distinct decision options');
    if (input.recommendation && !input.options.includes(input.recommendation)) throw bad(400, 'Recommendation must be an option');
    if (input.to?.node || input.from?.node) throw notStartedBad(400, 'REMOTE_DECISION_UNSUPPORTED', 'Decisions cannot cross machines yet; use bridge_send with expectReply=true. Nothing was queued.');
    const from = address(input.from), to = address(input.to);
    crossApp(from, to);
    const key = input.messageId ? `decision:${from.app}:${from.threadId}:${input.messageId}` : null;
    const fingerprint = canonicalJson({ ...input, from, to });
    if (key && this.state.keys[key]) { const old = this.state.keys[key]; if (old.fingerprint !== fingerprint) throw bad(409, 'Decision messageId conflict'); return this.state.decisions[old.id]; }
    await this.validateRecipient(to, { kind: 'decision_request' });
    if (key && this.state.keys[key]) { const old = this.state.keys[key]; if (old.fingerprint !== fingerprint) throw bad(409, 'Decision messageId conflict'); return this.state.decisions[old.id]; }
    const id = crypto.randomUUID();
    const decision = { id, from, to, question: input.question, options: input.options, recommendation: input.recommendation ?? null, context: input.context ?? null, status: 'pending', createdAt: new Date().toISOString() };
    this.state.decisions[id] = decision;
    if (key) this.state.keys[key] = { id, fingerprint };
    try {
      const message = this.prepareMessage({ from: input.from, to, text: `${input.question}\n选项：${JSON.stringify(input.options)}${input.recommendation ? `\n建议：${input.recommendation}` : ''}${input.context ? `\n背景：${input.context}` : ''}`, decisionId: id, expectReply: false }, 'decision_request');
      decision.messageId = message.id;
      this.commitQueue(); return decision;
    } catch (error) { delete this.state.decisions[id]; if (key) delete this.state.keys[key]; this.save(); throw error; }
  }
  // Answers with an offered option, or declines all of them with a reason. Both close the decision
  // and travel the same way, so a declined callback decision also wakes its waiting task.
  async answerDecision(input) {
    const decision = this.state.decisions[text(input.decisionId, 'decisionId')];
    if (!decision) throw bad(404, 'Decision not found');
    if (!equal(address(input.from), decision.to)) throw bad(403, 'Only the designated recipient can answer');
    const decline = input.decline === true;
    if (decline && input.answer !== undefined) throw bad(400, 'Give either an answer or decline=true, not both');
    if (decline) { text(input.context, 'context'); if (input.context.length > 32768) throw bad(400, 'The reason exceeds 32 KiB'); }
    else if (!decision.options.includes(input.answer)) throw bad(400, 'Answer must be one of the offered options. If none fits, use decline=true with the reason in context');
    const settled = () => {
      if (decision.status === 'withdrawn') throw Object.assign(bad(409, 'The chat that asked has withdrawn this decision'), { code: 'DECISION_WITHDRAWN' });
      if (!isAnswered(decision)) return false;
      if (decline ? decision.status !== 'declined' || decision.declineReason !== input.context : decision.answer !== input.answer) throw bad(409, 'Already answered differently');
      return true;
    };
    if (settled()) return decision;
    await this.validateRecipient(decision.from, { kind: 'decision_answer' });
    if (settled()) return decision;
    // A reopened decision (its earlier answer never reached the desktop) answers under a new message ID.
    const attempt = decision.reopenCount ? `:${decision.reopenCount}` : '';
    const reply = decline ? `${DECLINED}，这条决策已关闭。理由：${input.context}\n请按这个理由继续；仍需要选择时，重新提出决策。`
      : `已选择「${input.answer}」。${input.context ? ` ${input.context}` : ''}\n请继续原任务。`;
    const message = this.prepareMessage({ from: input.from, to: decision.from, text: reply, decisionId: decision.id, messageId: `decision-answer:${decision.id}${attempt}`, expectReply: false }, 'decision_answer');
    if (decline) { decision.declineReason = input.context; decision.status = 'declined'; } else { decision.answer = input.answer; decision.status = 'answered'; }
    decision.answerMessageId = message.id; decision.answeredAt = new Date().toISOString(); this.commitQueue(); return decision;
  }
  // The chat that asked no longer needs an answer. A question not sent yet is never sent; a chat
  // that may already have it gets one notice.
  async withdrawDecision(input) {
    const decision = this.state.decisions[text(input.decisionId, 'decisionId')];
    if (!decision) throw bad(404, 'Decision not found');
    if (!equal(address(input.from), decision.from)) throw bad(403, 'Only the chat that asked can withdraw a decision');
    text(input.reason, 'reason'); if (input.reason.length > 2000) throw bad(400, 'The reason exceeds 2000 characters');
    const settled = () => {
      if (decision.status === 'withdrawn') return true;
      if (decision.status !== 'pending') throw bad(409, `This decision is already ${decision.status}`);
      return false;
    };
    if (settled()) return decision;
    // Its answer is the only thing that resumes a task paused on a callback decision.
    const listed = await this.backendRequest(decision.from.app, '/v1/decisions'), context = `${decision.question}\n${decision.context ?? ''}`;
    if ((listed.decisions ?? []).some(row => row.status === 'pending' && row.threadId === decision.from.threadId && context.includes(row.id)))
      throw Object.assign(bad(409, 'A paused task waits for this answer, so it cannot be withdrawn'), { code: 'DECISION_RESUMES_TASK' });
    let reachable = true;
    try { await this.validateRecipient(decision.to, { kind: 'message' }); } catch { reachable = false; }
    if (settled()) return decision;
    const job = this.state.jobs[decision.messageId], request = this.state.messages[decision.messageId];
    if (job?.status === 'queued' && request) { job.status = request.status = 'completed'; job.skippedReason = 'decision_withdrawn'; }
    else if (reachable && job && !['failed', 'expired'].includes(job.status))
      decision.withdrawalMessageId = this.prepareMessage({ from: input.from, to: decision.to, text: `提问的会话已撤回这条决策，不用再回答。理由：${input.reason}`, decisionId: decision.id, messageId: `decision-withdrawn:${decision.id}`, expectReply: false }, 'message').id;
    decision.status = 'withdrawn'; decision.withdrawReason = input.reason; decision.withdrawnAt = new Date().toISOString(); this.commitQueue(); return decision;
  }
  // The desktop confirmed that it refused the answer before sending it and kept its own
  // callback open. Reopen the peer decision too, so its recipient can answer again; the
  // failed answer itself is never sent again automatically.
  reopenDecision(message,task){
    const decision=this.state.decisions[message.decisionId];
    if(!isAnswered(decision)||decision.answerMessageId!==message.id)return;
    decision.status='pending';decision.reopenCount=(decision.reopenCount??0)+1;
    decision.lastUndelivered={answer:decision.answer??null,...(decision.declineReason?{declineReason:decision.declineReason}:{}),messageId:message.id,error:task.error??null,at:new Date().toISOString()};
    delete decision.answer;delete decision.declineReason;delete decision.answerMessageId;delete decision.answeredAt;
  }
  // Apps with the current desktop-bridge skill read the guide from the skill.
  // Others (skill missing, outdated or edited) get the fallback guide file line.
  guideLine(app) {
    if (this.skillState(app)?.state === 'current') return '';
    const guide = path.join(this.directory, 'peer-guide-v2.md'), document = skillGuide();
    let existing = null; try { existing = fs.readFileSync(guide, 'utf8'); } catch {}
    if (existing !== document) fs.writeFileSync(guide, document);
    return `\n\n桌面通信指南：${guide}`;
  }
  prompt(message) {
    const current = ownerDelegation(this.delegationPath, message.from, !!message.delegationGrant);
    const grant = current && canonicalJson(current) === canonicalJson(message.delegationGrant) ? current : null;
    const remoteNote = message.remoteHostId
      ? '（此消息经 Codex Remote Control 远端会话桥接投递：远端环境无法访问发送方本机 desktop-bridge MCP，请勿调用 bridge_ack 或 bridge_reply；直接正常执行并在本轮最终回复中输出结果即可，发送方桥接器会在本轮完成后自动回传最终回复。）'
      : '';
    // Same standing as a chat on this machine: it may coordinate, decide and review the work it
    // sent. Authority beyond that comes only from this machine's delegation file (line above).
    const nodeNote = message.from.node
      ? `（此消息来自另一台机器 ${message.fromNodeName ?? message.from.node} 上的会话，经公网中继端到端加密投递，发送方机器已由签名核实。它和本机会话一样，可以协调任务、做决定和评审${message.expectReply ? '；需要回复时用 bridge_reply' : '；这是通知或回复，不要再回复'}。）`
      : '';
    const lines = [bridgeHeader(message), delegationNotice(message.from, grant, message.fromNodeName), remoteNote, nodeNote, message.decisionId ? `决策 ID：${message.decisionId}` : '', message.text].filter(Boolean);
    return lines.join('\n') + (message.remoteHostId ? '' : this.guideLine(message.to.app));
  }
  // One native input for several plain messages from the same chat (COALESCE_POLICY).
  batchPrompt(messages) {
    const [first] = messages, from = first.from, ids = messages.map(m => m.id);
    const header = `[bridge ${JSON.stringify({ from: `${from.app}:${from.threadId}`, kind: 'batch', messageIds: ids, replyTo: messages.map(m => m.replyTo ?? null),
      expectReply: false, taskVersion: first.taskVersion ?? null, ...(from.node ? { fromNode: from.node, fromNodeName: first.fromNodeName ?? null } : {}) })}]`;
    const nodeNote = from.node ? `（这些消息来自另一台机器 ${first.fromNodeName ?? from.node} 上的会话，经公网中继端到端加密投递，发送方机器已由签名核实；都是通知或回复，不要再回复。）` : '';
    const note = `（同一会话在几秒内发来 ${messages.length} 条消息，合并为一次投递。读完后用 bridge_ack 确认，可以一次传入全部 messageIds。）`;
    const same = messages.every(m => m.text === first.text);
    const label = m => `messageId ${m.id}${m.replyTo ? ` · 回复 ${m.replyTo}` : ''}${m.taskVersion && m.taskVersion !== first.taskVersion ? ` · ${m.taskVersion}` : ''}`;
    const body = same ? [`--- ${messages.length} 条内容相同 ---`, ...messages.map(label), '', first.text]
      : messages.flatMap((m, i) => [`--- ${i + 1}/${messages.length} · ${label(m)} ---`, m.text, '']);
    return [header, nodeNote, note, ...body].filter(line => line !== '').join('\n') + this.guideLine(first.to.app);
  }
  // Followers of a batch mirror the native delivery of the message that carried them.
  syncBatch(lead) {
    if (!lead?.batch) return;
    const leadMessage = this.state.messages[lead.id];
    for (const id of lead.batch) {
      if (id === lead.id || !this.state.jobs[id]) continue;
      if (Object.isFrozen(this.state.jobs[id])) this.mutable(id);
      const job = this.state.jobs[id], before = job.status;
      job.status = lead.status; job.taskId = lead.taskId; job.observedTurnId = lead.observedTurnId;
      if (lead.error) job.error = lead.error; else delete job.error;
      const waiting = ['queued', 'dispatching'].includes(this.state.messages[id]?.status);
      if (before === job.status && job.status !== 'delivered' && !waiting) continue;
      const message = this.mutable(id); if (!message) continue;
      message.batchedWith = lead.id;
      if (leadMessage?.deliveredAt) message.deliveredAt ??= leadMessage.deliveredAt;
      if (leadMessage?.nativeAcceptance) { message.nativeAcceptance = leadMessage.nativeAcceptance; message.responseMode ??= leadMessage.responseMode; }
      if (message.replyMessageId) continue;
      if (job.status === 'completed') {
        // The lead may complete straight from dispatch (native input accepted): its followers were delivered too.
        if (['queued', 'dispatching'].includes(message.status) && (leadMessage?.deliveredAt || message.deliveredAt)) message.status = message.consumption?.acknowledgedAt ? 'consumed' : 'delivered';
        if (['delivered', 'consumed'].includes(message.status)) message.status = 'completed';
      }
      else if (job.status === 'delivered') message.status = message.consumption?.acknowledgedAt ? 'consumed' : 'delivered';
      else if (!['queued', 'dispatching'].includes(job.status)) message.status = job.status;
    }
    this.save();
  }
  async processJob(job) {
    const message = this.state.messages[job.id];
    if (!message) return;
    const queuedHealth=job.status==='queued'&&message.kind==='health';
    if(queuedHealth&&!this.healthRecipientEnabled(message.to,message)){
      this.skipHealth(job,'health_unsubscribed_or_protected');return;
    }
    if(job.status==='queued'&&message.kind==='decision_request'&&isAnswered(this.state.decisions[message.decisionId])){
      job.status=message.status='completed';job.skippedReason='decision_already_answered';this.save();return;
    }
    if ((job.status === 'dispatching' || job.needsLookup) && !job.resumeDecisionId) {
      // A crash can separate the backend commit from the router receipt.
      // Reconcile by the backend's durable key without issuing another write.
      const record = await this.backendRequest(message.to.app, '/v1/dispatch-record?key=' + encodeURIComponent('peer-router:' + message.id));
      if (record.taskId && ['prepared','dispatching','resuming'].includes(record.status)) return;
      delete job.needsLookup;
      if (!record.taskId || !['running','completed','awaiting_decision','resumed'].includes(record.status)) {
        job.status = message.status = record.status === 'failed' ? 'failed' : 'unknown';
        // Keep what went wrong. Without it the router itself stopped between the send and its receipt.
        const cause = job.error ?? 'the router restarted during delivery';
        job.error = job.status === 'failed' ? `Delivery failed: ${cause}` : `Delivery not confirmed: ${cause}`;
        this.save();
        return;
      }
      delete job.error;
      job.taskId = record.taskId;
      job.status = message.status = 'delivered';
      message.deliveredAt ??= new Date().toISOString();
      this.save();
    }
    if (job.status === 'queued' || job.status === 'dispatching') {
      if (Date.now() > message.expiresAt && job.status === 'queued') {
        // Name what held it back: the sender may be on another machine and sees only this.
        job.status = message.status = 'expired';job.error='Message TTL elapsed before native dispatch'+(job.lastError?`. Last obstacle: ${job.lastError}`:'');this.save();return;
      }
      if (job.status === 'queued' && message.recipientUnchecked && !await this.remote.checkRecipient(message, job)) return;
      if (job.status === 'queued' && message.from.app !== 'bridge' && !message.from.node && !job.senderValidated) {
        await this.validate(message.from);
        job.senderValidated = true;
        // A decision can be withdrawn while its sender is being checked.
        if (job.status !== 'queued') return;
      }
      if(queuedHealth){
        const snapshot = await this.backendRequest(message.to.app, `/v1/threads/${message.to.threadId}`);
        if(snapshot.thread?.archived===true||snapshot.thread?.isArchived===true){
          this.unsubscribeHealth(message.to,'health_recipient_archived');return;
        }
        // Subscription/protection can change while the native read is pending.
        if(job.status!=='queued'||!this.healthRecipientEnabled(message.to,message)){
          if(job.status==='queued')this.skipHealth(job,'health_unsubscribed_or_protected');return;
        }
      }
      if(message.kind==='decision_answer'&&!isAnswered(this.state.decisions[message.decisionId]))return;
      // A burst from the same chat goes out as one input; the batch is fixed before the write-ahead save.
      const followers = (this.pendingBatches.get(job.id) ?? []).filter(id => id !== job.id && coalescable(this.state.messages[id], this.state.jobs[id]));
      this.pendingBatches.delete(job.id);
      if (!job.batch && followers.length) {
        const live = followers.filter(id => { const m = this.state.messages[id], j = this.state.jobs[id];
          if (Date.now() <= m.expiresAt) return true; j.status = m.status = 'expired'; j.error = 'Message TTL elapsed before native dispatch'; return false; });
        if (live.length) {
          job.batch = [job.id, ...live];
          for (const id of live) { const j = this.state.jobs[id]; j.status = 'dispatching'; j.batchLead = job.id; }
          job.prompt = this.batchPrompt(job.batch.map(id => this.state.messages[id]));
        }
      }
      job.status = 'dispatching';
      if (message.delegationGrant || !job.prompt) job.prompt = this.prompt(message);
      // Write-ahead: after a crash a 'dispatching' record makes the restart look the
      // dispatch up by its durable key instead of posting it again.
      if (!await this.save()) return this.postponeDispatch(job);
      if (this.store.closed) return;
      let task;
      try {
        if(message.kind==='decision_answer'){
          const peer=this.state.decisions[message.decisionId];
          if(!peer||!equal(peer.from,message.to)||peer.answerMessageId!==message.id)throw bad(400,'Decision answer does not match its requester');
          const listed=await this.backendRequest(message.to.app,'/v1/decisions');
          const pending=(listed.decisions??[]).filter(d=>d.threadId===message.to.threadId&&d.status==='pending');
          const context=`${peer.question}\n${peer.context??''}`;
          const matches=pending.filter(d=>context.includes(d.id));
          if(!job.resumeDecisionId&&(matches.length>1||pending.length&&!matches.length))throw Object.assign(bad(409,'Peer answer needs an explicit callback decision ID in its question or context'),{code:'DECISION_LINK_REQUIRED'});
          job.resumeDecisionId??=matches[0]?.id;
          // Persist the exact link before dispatch; after a restart the callback may
          // already be answered, so keep using its durable continuation result.
          if (!await this.save()) return this.postponeDispatch(job);
          if (this.store.closed) return;
          if(job.resumeDecisionId){
            const snapshot=await this.backendRequest(message.to.app,`/v1/threads/${message.to.threadId}`);
            if(snapshot.thread?.status?.type==='active'){
              job.status='queued';job.lastError='Callback continuation waits for the current turn';this.save();return;
            }
            const resumed=await this.backendRequest(message.to.app,`/v1/decisions/${job.resumeDecisionId}/respond`,'POST',{answer:peer.answer??DECLINED,peerDecisionId:peer.id,context:job.prompt,callbackMode:'peer'});
            task=resumed.continuation;
            if(!task)throw bad(502,'Decision continuation is missing');
          }
        }
        // Ordinary inputs, replies and decision questions use native delivery.
        // Only an explicitly linked callback answer resumes a tracked task.
        task??=await this.backendRequest(message.to.app, `/v1/threads/${message.to.threadId}/messages`, 'POST', { prompt: job.prompt,callbackMode:'peer',taskVersion:message.taskVersion??undefined,peerNotification:true,...(message.remoteHostId?{hostId:message.remoteHostId,trackTurnCompletion:true}:{}) }, `peer-router:${message.id}`);
      } catch (error) {
        if (['CACHED_TASK_OUTCOME_UNKNOWN', 'CACHED_TASK_FAILURE', 'RECOVERED_KEY_RESERVED', 'RECOVERY_KEY_REQUIRED'].includes(error.code)) {
          job.status = message.status = error.code === 'CACHED_TASK_FAILURE' ? 'failed' : 'unknown';
          job.error = error.message; this.save(); return;
        }
        if (error.status === 409) { job.status = 'queued';job.lastError=error.message;job.lastErrorCode=error.code;delete job.faultSince; this.save(); return; }
        if(error.status===503&&error.dispatchNotStarted){job.status='queued';delete job.faultSince;job.blockedByUpdate=error.code;job.lastError=error.message;job.lastErrorCode=error.code;this.save();return;}
        if(error.dispatchNotStarted&&[400,404].includes(error.status)){job.status=message.status='failed';job.error=error.message;job.lastErrorCode=error.code;this.save();return;}
        job.status = message.status = 'unknown'; job.error = error.message;
        if (!job.resumeDecisionId) job.needsLookup = true;
        this.save(); return;
      }
      if(task.completionEvidence==='native-input-accepted'){
        message.responseMode='explicit';message.nativeAcceptance=task.completionEvidence;
      }
      job.taskId = task.id;job.status = ['unknown', 'failed'].includes(task.status) ? task.status : 'delivered';
      if(job.status!=='delivered'){job.error=task.error??null;job.errorCode=task.errorCode??null;}
      if(message.kind==='decision_answer'&&job.resumeDecisionId&&task.status==='failed'&&task.dispatchOutcome==='not-started')this.reopenDecision(message,task);
      if(!message.replyMessageId)message.status=message.consumption?.acknowledgedAt?'consumed':job.status;
      if(job.status==='delivered')message.deliveredAt = new Date().toISOString();this.save();
      delete job.lastError;delete job.lastErrorCode;delete job.blockedByUpdate;delete job.faultSince;delete job.faultCount;this.save();
    }
    if (job.status !== 'delivered') return;
    const task = await this.backendRequest(message.to.app, `/v1/tasks/${job.taskId}`);
    if(task.turnId){job.observedTurnId=task.turnId;message.observedNativeTurnId=task.turnId;}
    if (['failed', 'unknown', 'interrupted'].includes(task.status)) { job.status = task.status;if(!message.replyMessageId)message.status = task.status;message.nativeTaskStatus=task.status;job.error = task.error; this.save(); return; }
    if (task.status === 'completed') {
      if(task.completionEvidence==='native-input-accepted'){
        message.responseMode='explicit';message.nativeAcceptance=task.completionEvidence;
        // Delivery finished. Consumption/reply remain independently tracked by
        // exact message ID, including after a router restart.
        job.status='completed';this.save();return;
      }
      message.completedAt = new Date().toISOString(); message.result = task.result;
      if (message.remoteHostId) {
        if (!message.consumption?.acknowledgedAt) {
          message.consumption = { status: 'acknowledged', acknowledgedAt: message.completedAt, turnId: task.turnId ?? null, evidence: 'remote-control-turn-completed' };
        }
        if (message.expectReply && !message.replyMessageId && !message.autoReplySuppressedBy) {
          const replyText = task.result?.trim() || `（远端会话 ${message.remoteHostId} 已完成本轮 ${task.turnId ?? ''}，未生成最终文本输出）`;
          await this.reply({ from: message.to, messageId: message.id, text: replyText, automatic: true });
        } else if (['delivered', 'consumed'].includes(message.status)) {
          message.status = 'completed';
        }
        job.status = 'completed';
        this.save();
        return;
      }
      if (message.expectReply && !message.replyMessageId && !message.autoReplySuppressedBy && message.responseMode!=='explicit' && task.result?.trim()) {
        if(!message.pendingTurnChecks?.length&&message.consumption?.turnId&&message.consumption.turnId===task.turnId)await this.reply({ from: message.to, messageId: message.id, text: task.result,automatic:true });
        else {message.status='awaiting_ack';job.status='awaiting_ack';message.awaiting='Native completion is not matched to an acknowledged input turn; use bridge_reply for an explicit response.';this.save();return;}
      }
      else if (['delivered','consumed'].includes(message.status)) message.status = 'completed';
      job.status = 'completed';
      this.save();
    }
  }
  // Nothing was sent: the write-ahead record could not be stored, so the job waits
  // for the next tick (and the next save attempt) instead of dispatching unrecorded.
  postponeDispatch(job) {
    job.status = 'queued'; job.lastError = 'Router state could not be saved; dispatch postponed until it can';
    job.lastErrorCode = 'STATE_NOT_DURABLE'; this.save();
  }
  // The backend may later find proof that a delivery with an unknown outcome did arrive
  // (bridge.mjs reconcileUnknown). Ask for its record once a minute; this never sends.
  async reconcileUnknown(now = Date.now()) {
    const due = Object.values(this.state.jobs).filter(job => {
      const message = this.state.messages[job.id];
      return job.status === 'unknown' && !job.relay && !job.batchLead && !job.needsLookup && !job.resumeDecisionId && message && !message.review && !message.archivedAt &&
        now - Date.parse(message.createdAt) < 25 * 3600000 && now >= (this.reconcileAt.get(job.id) ?? 0);
    });
    await Promise.all(due.map(async job => {
      this.reconcileAt.set(job.id, now + 60000);
      let record;
      try { record = await this.backendRequest(this.state.messages[job.id].to.app, '/v1/dispatch-record?key=' + encodeURIComponent('peer-router:' + job.id)); } catch { return; }
      if (!record?.taskId || record.status !== 'completed' || job.status !== 'unknown') return;
      const message = this.mutable(job.id); if (!message || message.review) return;
      job.taskId = record.taskId; job.status = 'delivered'; delete job.error; delete job.errorCode;
      message.deliveredAt ??= new Date().toISOString();
      if (!message.replyMessageId) message.status = message.consumption?.acknowledgedAt ? 'consumed' : 'delivered';
      this.reconcileAt.delete(job.id);
      if (job.batch) this.syncBatch(job);
      this.save();
    }));
  }
  async tick() {
      await this.reconcileUnknown();
      try { this.remote.tick(); } catch (error) { console.error(`remote tick failed: ${error.message}`); }
      const candidates = new Map();
      // Answers unblock paused tasks and may overtake older unsent notifications.
      // Completed history cannot dispatch. Keep batch followers for the repair
      // pass below, even when their job has already been marked completed.
      const jobs=Object.values(this.state.jobs)
        .filter(job=>job.batchLead || (!job.relay && (job.needsLookup || ['queued','dispatching','delivered'].includes(job.status))))
        .sort((a,b)=>Number(this.state.messages[b.id]?.kind==='decision_answer')-Number(this.state.messages[a.id]?.kind==='decision_answer'));
      // A batch follower only moves with its lead. If the router stopped between the lead's
      // dispatch and the copy to its followers, copy now; a follower whose lead is gone is unknown.
      for (const job of jobs) {
        // Also repair a follower whose job finished but whose message was left queued (fixed in syncBatch).
        const stranded = job.batchLead && job.status === 'completed' && ['queued', 'dispatching'].includes(this.state.messages[job.id]?.status);
        if (stranded) { const lead = this.state.jobs[job.batchLead]; if (lead && lead.status === 'completed') this.syncBatch(lead); continue; }
        if (!job.batchLead || !['queued', 'dispatching'].includes(job.status)) continue;
        const lead = this.state.jobs[job.batchLead];
        if (!lead) { job.status = 'unknown'; job.error = 'Batch lead record is missing'; const m = this.mutable(job.id); if (m && !m.replyMessageId) m.status = 'unknown'; this.save(); continue; }
        if (!['queued', 'dispatching'].includes(lead.status) && !this.busy.has(`${this.state.messages[lead.id]?.to.app}:${this.state.messages[lead.id]?.to.threadId}`)) this.syncBatch(lead);
      }
      const now = Date.now(), held = new Set();
      for (const job of jobs) {
        if (job.relay || job.batchLead || !job.needsLookup && !['queued', 'dispatching', 'delivered'].includes(job.status)) continue;
        const message = this.state.messages[job.id];
        // Serialize native inputs, not model turns. Polling a previously delivered
        // task must never hold up the next input to the same conversation.
        const lane=job.status==='delivered'?`:receipt:${job.id}`:'';
        const key = `${message.to.app}:${message.to.threadId}${lane}`;
        if (candidates.has(key) || held.has(key)) continue;
        // Replies made from one bridge_reply text wait until all exist, then go out together at once.
        if (message.replyGroup && coalescable(message, job) && !job.batch) {
          if (this.openReplyGroups.has(message.replyGroup)) { held.add(key); continue; }
          const members = jobs.filter(other => { const m = this.state.messages[other.id];
            return m?.replyGroup === message.replyGroup && coalescable(m, other) && `${m.to.app}:${m.to.threadId}` === key; })
            .map(other => this.state.messages[other.id]).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
          if (members.length > 1) { const lead = this.state.jobs[members[0].id]; this.pendingBatches.set(lead.id, members.map(m => m.id)); candidates.set(key, lead); continue; }
        }
        if (this.coalesce && coalescable(message, job) && !job.batch) {
          const pair = pairKey(message);
          const group = jobs.filter(other => coalescable(this.state.messages[other.id], other) && pairKey(this.state.messages[other.id]) === pair)
            .map(other => this.state.messages[other.id]).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).slice(0, this.coalesce.maxMessages);
          const burst = now - (this.lastPairDispatch.get(pair) ?? 0) < this.coalesce.quietMs;
          const newest = Date.parse(group.at(-1).createdAt), oldest = Date.parse(group[0].createdAt);
          // Anything else waiting for this chat (a request, a decision) goes out now, after the held messages: order is kept.
          const behind = jobs.some(other => other.status === 'queued' && !other.relay && !other.batchLead && !coalescable(this.state.messages[other.id], other) &&
            `${this.state.messages[other.id]?.to.app}:${this.state.messages[other.id]?.to.threadId}` === key);
          if (!behind && (burst || group.length > 1) && now - newest < this.coalesce.quietMs && now - oldest < this.coalesce.maxHoldMs) { held.add(key); continue; }
          if (group.length > 1) { const lead = this.state.jobs[group[0].id]; this.pendingBatches.set(lead.id, group.map(m => m.id)); candidates.set(key, lead); continue; }
        }
        candidates.set(key, job);
      }
      await Promise.allSettled([...candidates].map(async ([key, job]) => {
        if (this.busy.has(key)) return;
        this.busy.add(key);
        const before = job.status, message = this.state.messages[job.id];
        try { await this.processJob(job); }
        catch (error) {
          // Unexpected failures outside the dispatch handlers (sender validation, reads) are
          // retried every tick; remember when this exact error started so it can be reported.
          if(job.lastError!==error.message||!job.faultSince){job.faultSince=new Date().toISOString();job.faultCount=0;}
          job.faultCount=(job.faultCount??0)+1;
          job.lastError = error.message;job.lastErrorCode=error.code;if(error.status===503)job.blockedByUpdate=error.code; this.save(); }
        finally {
          this.pendingBatches.delete(job.id);
          if (before === 'queued' && job.status !== 'queued' && message && ['message', 'reply'].includes(message.kind)) this.lastPairDispatch.set(pairKey(message), Date.now());
          if (job.batch) { try { this.syncBatch(job); } catch (error) { console.error(`batch sync failed: ${error.message}`); } }
          this.busy.delete(key);
        }
      }));
  }
  receive(who, after = '',includeArchived=false,summaryOnly=false) { address(who); const rows = Object.values(this.state.messages).filter(message => equal(message.to, who)); const index = after ? rows.findIndex(row => row.id === after) : -1; const visible=rows.slice(index + 1).filter(row=>includeArchived||!row.archivedAt);return { messages:summaryOnly?visible.map(({id,kind,status,from,to,archivedAt,consumption,taskVersion})=>({id,kind,status,from,to,archivedAt,consumption,taskVersion})):visible, cursor: rows.at(-1)?.id ?? after,receipt:this.receipt(who,null) }; }
  // An owner conclusion stands only while the job is in the state it was recorded for.
  ownerReviewed(message){return !!message.review&&message.review.jobStatus===this.state.jobs[message.id]?.status;}
  // Owner-only (console and CLI through /v1/admin, never an MCP tool: a session must not
  // mark its own messages as handled). Records what the owner concluded about a message
  // that needs a check. Nothing is dispatched, retried or replayed; the job keeps its state.
  reviewMessage(input={}){
    const message=this.state.messages[text(input.id,'id')];if(!message)throw bad(404,'Message not found');
    const receipt=this.delivery(message);
    if(input.clear===true){
      if(message.archivedAt&&message.review)throw bad(409,'An archived review cannot be withdrawn');
      const mutable=this.mutable(message.id);delete mutable.review;this.save();return {review:null,delivery:this.delivery(mutable)};
    }
    if(input.outcome!==undefined||!message.review){
      if(!REVIEW_OUTCOMES.has(input.outcome))throw bad(400,'outcome must be confirmed_delivered, confirmed_not_delivered or ignored');
      if(input.note!==undefined&&(typeof input.note!=='string'||input.note.length>512))throw bad(400,'note must be text up to 512 characters');
      if(!REVIEWABLE_STAGES.has(receipt.stage))throw bad(409,`Only messages that need a check can be reviewed; this one is ${receipt.stage}`);
      const mutable=this.mutable(message.id);
      mutable.review={outcome:input.outcome,note:(input.note??'').trim(),reviewedAt:new Date().toISOString(),stage:receipt.stage,jobStatus:receipt.jobStatus};
    }
    const current=this.mutable(message.id);
    if(input.archive===true){
      if(!this.ownerReviewed(current))throw bad(409,'Record a conclusion before archiving');
      if(!current.archivedAt){current.archivedAt=new Date().toISOString();current.archiveReason=`owner review: ${current.review.outcome}`;}
    }
    this.save();return {review:current.review,delivery:this.delivery(current)};
  }
  archiveMessages(input){
    const who=address(input.from);text(input.reason,'reason');
    if(input.reason.length>512||!Array.isArray(input.messageIds)||input.messageIds.length<1||input.messageIds.length>100)throw bad(400,'Provide 1-100 exact messageIds and a reason up to 512 characters');
    const rows=[...new Set(input.messageIds)].map(id=>{const row=this.state.messages[id];if(!row)throw bad(404,'Message not found');if(!equal(row.to,who))throw bad(403,'Only the recipient can archive this message');if(!this.ownerReviewed(row)&&(!['completed','failed','interrupted','expired'].includes(this.state.jobs[id]?.status)||!['completed','replied','failed','interrupted','expired'].includes(row.status)))throw bad(409,'Only terminal messages may be archived; active/unknown/unconfirmed tasks remain visible');return row;});
    for(const row of rows)if(!row.archivedAt){const mutable=this.mutable(row.id);mutable.archivedAt=new Date().toISOString();mutable.archiveReason=input.reason;}
    this.save();return {archivedMessageIds:rows.map(row=>row.id),consumptionUnchanged:true,receipt:this.receipt(who,null)};
  }
  // Owner-only maintenance (CLI and console, never an MCP tool). Selects finished
  // messages by exact ID or by age (optionally one chat), previews by default, and on
  // apply archives the removed records to <root>/archive, verifies the archive, then
  // deletes them. A message and its reply are removed together or not at all.
  deleteMessages(input = {}) {
    const ids = input.messageIds, days = input.olderThanDays, thread = input.thread ? address(input.thread) : null;
    if ((ids === undefined) === (days === undefined)) throw bad(400, 'Provide either messageIds or olderThanDays');
    if (ids !== undefined && (!Array.isArray(ids) || ids.length < 1 || ids.length > 1000 || ids.some(id => typeof id !== 'string' || !id))) throw bad(400, 'messageIds must list 1-1000 message IDs');
    if (days !== undefined && (typeof days !== 'number' || !Number.isFinite(days) || days < 1)) throw bad(400, 'olderThanDays must be a number of at least 1');
    if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > 512)) throw bad(400, 'reason must be text up to 512 characters');
    const messages = this.state.messages, jobs = this.state.jobs, cutoff = days === undefined ? null : Date.now() - days * 86400000;
    let protectedThreads = [];
    try { protectedThreads = JSON.parse(fs.readFileSync(path.join(this.directory, 'protected-threads.json'))).threadIds ?? []; } catch {}
    const pendingDecision = new Set(Object.values(this.state.decisions).filter(row => !['answered', 'declined', 'withdrawn', 'cancelled', 'expired'].includes(row.status)).flatMap(row => [row.messageId, row.answerMessageId]).filter(Boolean));
    const blocker = message => {
      const job = jobs[message.id];
      // An unknown outcome may go only after the owner has recorded a conclusion for it.
      const reviewed = !!job && this.ownerReviewed(message);
      if (!job || !(DELETABLE_JOB.has(job.status) || reviewed)) return job?.status === 'unknown' ? 'outcome unknown and not reviewed by the owner' : `job is ${job?.status ?? 'missing'}`;
      if (!reviewed && !DELETABLE_MESSAGE.has(message.status) && !(message.status === 'delivered' && input.includeUnacknowledged === true)) return message.status === 'delivered' ? 'delivered but never acknowledged (use includeUnacknowledged)' : `message is ${message.status}`;
      if (message.pendingTurnChecks?.length) return 'reply evidence is still being captured';
      if (pendingDecision.has(message.id)) return 'a pending decision refers to it';
      if (protectedThreads.includes(message.from.threadId) || protectedThreads.includes(message.to.threadId)) return 'protected chat';
      return null;
    };
    const selected = ids !== undefined ? [...new Set(ids)] : Object.values(messages).filter(message =>
      Date.parse(message.createdAt) < cutoff && (!thread || equal(message.from, thread) || equal(message.to, thread))).map(message => message.id);
    const remove = new Set(), skipped = [], decided = new Set();
    for (const id of selected) {
      if (decided.has(id)) continue;
      const message = messages[id];
      if (!message) { skipped.push({ id, reason: 'not found' }); decided.add(id); continue; }
      // A message and its final reply form one unit.
      const unit = [message, message.replyMessageId && messages[message.replyMessageId], message.replyTo && messages[message.replyTo]?.replyMessageId === id && messages[message.replyTo]].filter(Boolean);
      const reasons = unit.map(row => [row.id, blocker(row)]).filter(([, reason]) => reason);
      for (const row of unit) decided.add(row.id);
      if (reasons.length) for (const row of unit) skipped.push({ id: row.id, reason: row.id === reasons[0][0] ? reasons[0][1] : `linked ${reasons[0][0] === row.replyMessageId ? 'reply' : 'message'} ${reasons[0][0]} is kept: ${reasons[0][1]}` });
      else for (const row of unit) remove.add(row.id);
    }
    const summary = id => { const m = messages[id]; return { id, kind: m.kind, status: m.status, jobStatus: jobs[id]?.status ?? null, from: m.from, to: m.to, createdAt: m.createdAt, textLength: m.text?.length ?? 0 }; };
    const result = { apply: input.apply === true, deletable: [...remove].map(summary), skipped, deleted: 0, archive: null };
    if (!result.apply || !remove.size) return result;
    const keyEntries = Object.entries(this.state.keys).filter(([key, entry]) => !key.startsWith('decision:') && remove.has(entry.id) && !entry.deletedAt);
    const deletedAt = new Date().toISOString();
    const record = { schemaVersion: 1, deletedAt, reason: input.reason ?? null,
      records: [...remove].map(id => ({ message: messages[id], job: jobs[id] ?? null, keys: Object.fromEntries(keyEntries.filter(([, entry]) => entry.id === id)) })) };
    fs.mkdirSync(this.archiveDirectory, { recursive: true });
    const archive = path.join(this.archiveDirectory, `desktop-bridge-messages-${deletedAt.replace(/[-:.]/g, '')}-${crypto.randomUUID().slice(0, 8)}.json`);
    const body = JSON.stringify(record, null, 2) + '\n';
    writeJson(archive, record);
    if (fs.readFileSync(archive, 'utf8') !== body) throw bad(500, 'Deleted-message archive readback failed; nothing was deleted');
    for (const [key, entry] of keyEntries) this.state.keys[key] = { id: entry.id, fingerprintSha256: sha256(entry.fingerprint ?? ''), deletedAt };
    for (const id of remove) { delete messages[id]; delete jobs[id]; }
    this.save();
    return { ...result, deleted: remove.size, archive };
  }
  async health(app){
    const apps=app&&app!=='all'?[app]:['codex','claude','deepseek','antigravity'];
    return this.healthMonitor.check(apps);
  }
  healthRecipientEnabled(who,message){
    let protectedThreads=[];try{protectedThreads=JSON.parse(fs.readFileSync(path.join(this.directory,'protected-threads.json'))).threadIds??[];}catch{}
    if(protectedThreads.includes(who.threadId))return false;
    return Object.values(this.state.healthSubscribers).some(row=>equal(row.who,who)&&(!message?.healthApp||!row.apps||row.apps.includes(message.healthApp)));
  }
  skipHealth(job,reason){
    job.status=this.state.messages[job.id].status='expired';job.skippedReason=reason;this.save();
  }
  unsubscribeHealth(who,reason='health_unsubscribed'){
    for(const [key,row] of Object.entries(this.state.healthSubscribers))if(equal(row.who,who))delete this.state.healthSubscribers[key];
    for(const job of Object.values(this.state.jobs)){
      const message=this.state.messages[job.id];
      if(job.status==='queued'&&message?.kind==='health'&&equal(message.to,who))this.skipHealth(job,reason);
    }
    this.save();
  }
  async setHealthSubscription(input){
    const who=address(input.from);
    if(typeof input.subscribe!=='boolean')throw bad(400,'subscribe must be boolean');
    // Removing a local subscription must work even when its desktop is unavailable.
    if(!input.subscribe){this.unsubscribeHealth(who);return;}
    const snapshot=await this.backendRequest(who.app,`/v1/threads/${encodeURIComponent(who.threadId)}`);
    if(snapshot.thread?.archived===true||snapshot.thread?.isArchived===true)throw bad(409,'Archived chats cannot subscribe to health notifications');
    this.state.healthSubscribers[`${who.app}:${who.threadId}`]={who,apps:input.app&&input.app!=='all'?[input.app]:null};this.save();
  }
  recordHealth(result,transition){
    const file={codex:'codex-mcp-compatibility.json',claude:'claude-attach-compatibility.json'}[result.app];let version=null;try{const m=JSON.parse(fs.readFileSync(sourcePath(ROOT,file)));version=m.version??m.desktopVersion;}catch{}
    result.validatedDesktopVersion=version;
    if(!result.ok||transition||Date.now()-(this.healthLogAt.get(result.app)??0)>=300000){
      try{fs.appendFileSync(path.join(this.directory,'health-probes.jsonl'),JSON.stringify({event:'health_probe',...result,transition})+'\n',{mode:0o600});this.healthLogAt.set(result.app,Date.now());}catch{}
    }
    if(transition){
      for(const subscriber of Object.values(this.state.healthSubscribers)){
        if(subscriber.apps&&!subscriber.apps.includes(result.app))continue;
        if(!this.healthRecipientEnabled(subscriber.who))continue;
        const detail=transition==='failure'?`${result.failedStep}，本次 ${result.elapsedMs}ms，连续 ${result.consecutiveFailures} 次失败，${result.errorCode}：${result.error}`:`本次 ${result.elapsedMs}ms，上次故障步骤 ${result.lastFailure?.step??'unknown'}，已清除 ${result.recoveredFailures} 次连续失败`;
        const id=crypto.randomUUID(),text=`桌面桥接健康状态：${result.app} ${transition==='recovery'?'已恢复':'持续探测失败'}。${detail}。${result.repair??''} 请用 bridge_health 查看详情。这是健康通知，不要求回复。`;
        this.enqueue({id,kind:'health',healthApp:result.app,from:{app:'bridge',threadId:'health-monitor'},to:subscriber.who,text,expectReply:false,status:'queued',createdAt:new Date().toISOString(),expiresAt:Date.now()+3600000,consumption:{status:'unconfirmed',turnId:null},protocolVersion:2});
      }
    }
    this.save();
  }
  close() { clearInterval(this.timer);clearInterval(this.healthTimer);clearInterval(this.callbackTimer);clearInterval(this.maintenanceTimer);clearInterval(this.coolTimer);this.healthMonitor.close();this.store.close(); }
}

// Only deep-frozen pairs can reuse a redacted receipt. Mutable receipts can
// change between saves, and thawing replaces the message or job identity.
function queueResponse(router, cache, request, response) {
  const rows = Object.values(router.state.messages).reverse();
  const hash = crypto.createHash('sha256').update('{"messages":[');
  for (let i = 0; i < rows.length; i++) {
    const message = rows[i], job = router.state.jobs[message.id];
    const cached = cache.get(message);
    let text;
    if (cached && cached.job === job) text = cached.text;
    else {
      text = JSON.stringify(publicResult(router.delivery(message)));
      if (Object.isFrozen(message) && Object.isFrozen(job)) cache.set(message, {job, text});
    }
    if (i) hash.update(',');
    hash.update(text);
    rows[i] = text;
  }
  const tag = '"' + hash.update(']}').digest('hex') + '"';
  response.setHeader('ETag', tag);
  response.setHeader('Cache-Control', 'no-store');
  if (request.headers['if-none-match'] === tag) {
    response.writeHead(304); response.end(); return;
  }
  response.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
  response.end('{"messages":[' + rows.join(',') + ']}');
}

export async function startRouter({ gemini, directory, port = 43130, backendRequest, healthOptions, delegationPath, storeOptions } = {}) {
  const initializing=(req,res)=>{res.writeHead(503,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'Router is initializing',code:'SERVICE_INITIALIZING'}));};
  const server=http.createServer(initializing);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  try {
  const router = new PeerRouter({ directory, backendRequest, healthOptions, delegationPath, storeOptions });
  const receiptCache = new WeakMap();
  // Independent native operations do not report Router state. Never replace
  // their actual outcome with an unrelated queue flush error.
  const independent = new Set(['/health','/v1/health/snapshot','/v1/compatibility','/v1/native',
    '/v1/gemini','/v1/create-task','/v1/set-permissions','/v1/waiting/read','/v1/waiting/answer']);
  if (!backendRequest) router.remote.openApps = openApps;
  const handleRequest = async (request, response) => {
    // A response never runs ahead of the state it reports: if anything changed while
    // the request was handled, answer once that change is on disk (as the old
    // synchronous save did), without holding up other requests meanwhile.
    let pathname;
    const reply = async (status, body) => {
      const payload = JSON.stringify(publicResult(body));
      // A duplicate can arrive after the first request mutated memory but
      // before its write completed. Do not acknowledge either on a failed save.
      const needsCommit = router.store.pending && !independent.has(pathname);
      if (status < 300 && needsCommit && !await router.store.whenDurable()) {
        response.writeHead(503, {'Content-Type': 'application/json; charset=utf-8'});
        response.end(JSON.stringify({code:'STATE_NOT_DURABLE',dispatchStage:'unknown',
          error:'Router state could not be saved. Check the existing request before retrying.'}));
        return;
      }
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(payload);
    };
    try {
      const url = new URL(request.url, 'http://localhost');
      pathname = url.pathname;
      if (request.headers.origin) throw bad(401, 'Local router authorization required');
      // Script callers authenticate with their own whitelisted credential, never the router token.
      if (request.method === 'POST' && url.pathname === SCRIPT_ROUTE) {
        let bytes = 0; const chunks = []; for await (const chunk of request) { bytes += chunk.length; if (bytes > 1024 * 1024) throw bad(413, 'Request too large'); chunks.push(chunk); }
        return reply(202, await scriptCreateTask(router, request.headers, JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      }
      if (request.headers.authorization !== `Bearer ${router.state.token}`) throw bad(401, 'Local router authorization required');
      if (request.method === 'GET' && url.pathname === '/health') return reply(200, { ok: true, canaryProtocol:1, pid: process.pid, messages: Object.keys(router.state.messages).length });
      if (request.method === 'GET' && url.pathname === '/v1/health/snapshot') return reply(200, { health: healthSnapshot(router.state.health) });
      if(request.method==='GET'&&url.pathname==='/v1/compatibility')return reply(200,await coordinator.doctor());
      let data = {}; if (request.method === 'POST') { let bytes = 0; const chunks = []; for await (const chunk of request) { bytes += chunk.length; if (bytes > 1024 * 1024) throw bad(413, 'Request too large'); chunks.push(chunk); } data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      const validation=canaryReceipt(router.directory,url.pathname,data);
      if(validation) return reply(200,validation);
      switch (url.pathname) {
        case '/v1/gemini': {
          if (request.method !== 'POST') throw bad(400,'POST required');
          return reply(200,await gemini.call(data.name,data.args));
        }
        case '/v1/send': { const message = await router.send(data); return reply(202, {...message, delivery:router.delivery(message)}); }
        case '/v1/relay/status': return reply(200, router.remote.setStatus(data));
        case '/v1/relay/pending': return reply(200, router.remote.pending(data));
        case '/v1/relay/outbound': return reply(200, router.remote.outbound(data));
        case '/v1/relay/inbound': return reply(200, await router.remote.inbound(data));
        case '/v1/relay/nodes': return reply(200, router.remote.nodes());
        case '/v1/relay/state': {
          const level = router.remote.controllerLevel(data.controller);
          if (level === 'owner' || level === 'watch') await router.remote.refreshWaiting();
          return reply(200, { state: router.remote.stateSummary({ level }) });
        }
        // The owner's console only; no MCP tool reaches these (docs/multi-node-relay.md §11.7).
        case '/v1/waiting/read': return reply(200, await router.answers.read(data));
        case '/v1/waiting/answer': return reply(200, await router.answers.answer(data));
        case '/v1/relay/thread': return reply(200, await router.remote.readThread(data));
        case '/v1/relay/threads': {
          if (data.app !== undefined && !['codex','claude','deepseek','antigravity'].includes(data.app)) throw bad(400, 'Unknown app');
          return reply(200, await router.remote.queryThreads(data));
        }
        case '/v1/reply': return reply(202, await router.reply(data));
        case '/v1/ack': return reply(200,await router.acknowledge(data));
        case '/v1/health': {
          if(data.app&&!['codex','claude','deepseek','antigravity','all'].includes(data.app))throw bad(400,'Unknown app');
          if(data.subscribe!==undefined)await router.setHealthSubscription(data);
          return reply(200,await router.health(data.app));
        }
        case '/v1/create-task': {
          if(data.toNode)throw notStartedBad(400,'REMOTE_TASK_UNSUPPORTED','Creating tasks on another machine needs owner approval and is not available yet. Nothing was created.');
          address(data.from);await router.validate(data.from);
          if(!['codex','claude','deepseek','antigravity'].includes(data.app))throw bad(400,'Unknown app');
          crossApp(data.from,{app:data.app,threadId:'new'});
          if(data.input?.threadId)throw bad(400,'create-task creates a new chat; use bridge_send for an existing chat');
          text(data.idempotencyKey,'idempotencyKey');
          text(data.input?.prompt,'prompt');
          const header=`[bridge ${JSON.stringify({from:`${data.from.app}:${data.from.threadId}`,kind:'task_creation',requestId:data.idempotencyKey,taskVersion:data.input.taskVersion??null,expectReply:false})}]`;
          const grant = ownerDelegation(router.delegationPath, data.from, verifiedPeer(data.from));
          const notice = grant ? delegationNotice(data.from, grant) : '';
          const input={...data.input,prompt:`${header}\n${notice}这是创建操作的 requestId，不是可 ack/reply 的收件箱 messageId；任务状态由 bridge_task 跟踪。\n\n${data.input.prompt}`};
          // Without a project, workspace or cwd the new chat works where its creator works.
          // projectless:true opts out. Antigravity cannot choose a workspace yet.
          let workspace = { source: 'explicit' };
          const projectless = input.projectless === true; delete input.projectless;
          if (projectless) { input.target = { type: 'projectless' }; workspace = { source: 'none' }; }
          else if (!['projectId', 'workspaceId', 'cwd', 'target'].some(key => input[key] !== undefined)) {
            const cwd = data.app === 'antigravity' ? null : await router.creatorWorkspace(data.from);
            if (cwd) { input.cwd = cwd; workspace = { source: 'creator', cwd }; }
            else workspace = { source: 'none', reason: data.app === 'antigravity' ? 'Antigravity cannot choose a workspace yet' : 'the creating chat has no workspace folder' };
          }
          try {
            const created = await router.backendRequest(data.app,'/v1/tasks','POST',input,`mcp-create:${data.from.app}:${data.from.threadId}:${data.idempotencyKey}`);
            return reply(202,{...created,workspace});
          } catch (error) {
            if (workspace.source === 'creator' && error.code === 'CWD_NOT_REGISTERED')
              throw Object.assign(bad(400, `The new chat would use the creating chat's folder ${workspace.cwd}, but it is not a registered ${data.app} project. Add that folder as a project in ${data.app}, pass projectId, or pass projectless:true. No chat was created.`), { code: 'WORKSPACE_NOT_REGISTERED', dispatchNotStarted: true, dispatchStage: 'notStarted' });
            throw error;
          }
        }
        case '/v1/set-permissions':{
          address(data.from);await router.validate(data.from);if(data.app!=='codex')throw bad(400,'Permission updates are Codex-only');text(data.threadId,'threadId');
          if(!data.input?.sandboxMode||Object.keys(data.input).some(key=>!['sandboxMode','approvalPolicy','writableRoots'].includes(key)))throw bad(400,'Explicit sandboxMode and permission fields only are required');
          return reply(200,await router.backendRequest('codex',`/v1/threads/${encodeURIComponent(data.threadId)}/permissions`,'POST',data.input));
        }
        case '/v1/request-decision': return reply(202, await router.requestDecision(data));
        case '/v1/answer-decision': return reply(202, await router.answerDecision(data));
        case '/v1/withdraw-decision': return reply(202, await router.withdrawDecision(data));
        case '/v1/receive': return reply(200, router.receive(data.who, data.after,data.includeArchived,data.summaryOnly));
        case '/v1/archive-messages':return reply(200,router.archiveMessages(data));
        // Owner maintenance for the CLI and console; deliberately absent from the MCP tool catalog.
        case '/v1/admin/delete-messages':return reply(200,router.deleteMessages(data));
        case '/v1/admin/review-message':return reply(200,router.reviewMessage(data));
        // Without who: every decision (the console's waiting list); with it, the ones that chat answers.
        case '/v1/decisions': return reply(200, { decisions: Object.values(router.state.decisions).filter(row => (data.who === undefined || equal(row.to, address(data.who))) && (!data.status || row.status === data.status)) });
        case '/v1/outbox': return reply(200, router.outbox(data));
        case '/v1/queue':
          if (request.method === 'GET') return queueResponse(router, receiptCache, request, response);
          return reply(200,{messages:Object.values(router.state.messages).map(m=>router.delivery(m)).reverse()});
        case '/v1/message': { const alias=data.from && router.state.keys[`${address(data.from).app}:${data.from.threadId}:${data.id}`]; const message = router.state.messages[alias?.id ?? data.id]; if (!message) throw bad(404, 'Message not found'); return reply(200, { message, job: router.state.jobs[message.id], delivery:router.delivery(message) }); }
        case '/v1/native': { if (!['codex', 'claude', 'deepseek', 'antigravity'].includes(data.app) || !/^\/v1\/(threads|projects|models|capabilities|tasks)(?:[/?]|$)/.test(data.route) || (data.method && data.method !== 'GET')) throw bad(400, 'Read-only native route required'); return reply(200, await router.backendRequest(data.app, data.route)); }
        default: throw bad(404, 'Unknown route');
      }
    } catch (error) { const details=errorData(error,500);await reply(details.httpStatus,{...details,error:details.message,...(error.retryAfterSeconds?{retryAfterSeconds:error.retryAfterSeconds}:{})}); }
  };
  // The token in connection.json must already be in the durable state it came from.
  // A refused write is retried (every save does) a few times before startup gives up.
  for (let attempt = 1; !await router.store.whenDurable(); attempt++) {
    if (attempt >= 5) { router.close(); throw Object.assign(new Error('Router state could not be saved at startup'), { code: router.saveFailure?.code ?? 'SAVE_FAILED' }); }
    router.save();
  }
  writeStartupJson(path.join(router.directory, 'connection.json'), { baseUrl: `http://127.0.0.1:${server.address().port}`, token: router.state.token, pid: process.pid });
  gemini ??= geminiService(!directory && !backendRequest && process.env.DAB_GEMINI_ENABLED === '1');
  server.removeListener('request',initializing);server.on('request',handleRequest);
  router.healthTimer=setInterval(()=>{if(!Object.keys(router.state.healthSubscribers).length)return;for(const app of ['codex','claude','deepseek','antigravity'])void router.healthMonitor.probe(app).catch(()=>{});},30000);router.healthTimer.unref();
  router.callbackTimer=setInterval(()=>{for(const app of ['codex','claude','deepseek','antigravity'])void router.callbackForwarder.poll(app).catch(error=>{router.state.callbackErrors??={};router.state.callbackErrors[app]={code:error.code??'CALLBACK_FORWARD_FAILED',message:error.message,at:new Date().toISOString()};router.save();});},3000);router.callbackTimer.unref();
  return { router, server, close: async () => { await gemini.close?.(); return new Promise(resolve => { router.close(); server.close(resolve); server.closeAllConnections(); }); } };
  }catch(error){await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});throw error;}
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const running = await startRouter(); console.log('Desktop peer router ready on 127.0.0.1:43130');
  let maintaining=false;
  const maintenance=()=>{
    if(maintaining)return;maintaining=true;
    let python='python';try{python=JSON.parse(fs.readFileSync(sourcePath(ROOT,'runtime/supervisor/config.json'))).python??python;}catch{}
    execFile(python,[sourcePath(ROOT,'maintenance.py'),'--apply'],{windowsHide:true,timeout:60000},(error,stdout)=>{
      maintaining=false;let result;try{if(!error)result=JSON.parse(stdout);}catch(parseError){error=parseError;}
      atomic(path.join(running.router.directory,'maintenance-status.json'),{time:new Date().toISOString(),ok:!error,...error?{error:error.message}:{result}});
    });
  };
  running.router.maintenanceTimer=setInterval(maintenance,86400000);running.router.maintenanceTimer.unref();maintenance();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void running.close().then(() => process.exit(0)));
}
